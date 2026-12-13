import { fixtureInference, fixturePage } from "./summary-fixtures";
import { retrieveArticle } from "./article";
import type { ArticleFetch } from "./article";
import { logger } from "../lib/logger";
import { inferenceResult, prepareInference } from "./summary-inference";
import type { SummaryInput, SummarySource } from "./summary-inference";

const MAX_ATTEMPTS = 3;
const BATCH_SIZE = 100;
const MAX_BATCHES = 10;
const quotaFull = `(SELECT count(*) FROM item_summaries WHERE reserved_at >= ? AND reserved_at < ?)
  >= (SELECT daily_limit FROM summary_settings WHERE id = 1)`;
const CLAIM_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const available = `(status = 'pending' OR (status = 'processing' AND claim_expires_at <= ?))`;

type SummaryQueue = Pick<Queue<string>, "sendBatch">;
type Runner = (
  model: string,
  input: SummaryInput,
  options: GatewayOptions,
) => Promise<AiTextGenerationOutput>;
interface Job extends SummarySource {
  url: string | null;
  hostname: string;
  attempts: number;
  enabled: number;
  overLimit: number;
  requiresRetrieval: number;
}

/** Close the outbox when capacity runs out, including work not yet sent to the queue. */
function skipExcess(db: D1Database, now: number) {
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  return db
    .prepare(`UPDATE item_summaries SET status = 'skipped', completed_at = ?,
      diagnostic = 'Daily limit reached', alternate_feed_body = NULL, claim_id = NULL, claim_expires_at = NULL
    WHERE ${quotaFull} AND reserved_at IS NULL AND attempts < ? AND ${available}`)
    .bind(now, day, day + DAY_MS, MAX_ATTEMPTS, now);
}

/** Snapshot once: sending does not remove pending rows, and consumers may claim them mid-dispatch. */
export async function dispatchSummaries(db: D1Database, queue: SummaryQueue) {
  const now = Date.now();
  const [, { results }] = await db.batch<{ item_id: string }>([
    skipExcess(db, now),
    db
      .prepare(`SELECT item_id FROM item_summaries WHERE ${available}
      ORDER BY created_at, item_id LIMIT ?`)
      .bind(now, BATCH_SIZE * MAX_BATCHES),
  ]);
  for (let i = 0; i < results.length; i += BATCH_SIZE) {
    await queue.sendBatch(
      results
        .slice(i, i + BATCH_SIZE)
        .map(({ item_id }) => ({ body: item_id })),
    );
  }
}

/** Claim and read the winning Item and current policy in one transaction. */
async function claimJob(
  db: D1Database,
  id: string,
  claim: string,
  now: number,
) {
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  const [, , row] = await db.batch<Job>([
    // A crash during the last attempt must not grant a fourth inference.
    db
      .prepare(`UPDATE item_summaries SET status = 'failed', completed_at = ?,
        diagnostic = 'Final processing claim expired', alternate_feed_body = NULL, claim_id = NULL, claim_expires_at = NULL
      WHERE item_id = ? AND attempts >= ? AND ${available}`)
      .bind(now, id, MAX_ATTEMPTS, now),
    db
      .prepare(`UPDATE item_summaries SET status = 'processing', claim_id = ?, claim_expires_at = ?,
        attempts = attempts + 1
      WHERE item_id = ? AND ${available}`)
      .bind(claim, now + CLAIM_MS, id, now),
    db
      .prepare(`SELECT s.attempts, s.requires_retrieval AS requiresRetrieval, i.url, s.hostname,
      coalesce(s.alternate_feed_body, i.content) AS content,
      g.model, g.default_prompt AS prompt, r.prompt_extension AS extension,
      (g.enabled = 1 AND r.enabled = 1) AS enabled,
      (s.reserved_at IS NULL AND ${quotaFull}) AS overLimit
      FROM item_summaries s JOIN items i ON i.id = s.item_id
      LEFT JOIN summary_settings g ON g.id = 1
      LEFT JOIN summary_rules r ON r.hostname = s.hostname
      WHERE s.item_id = ? AND s.claim_id = ?`)
      .bind(day, day + DAY_MS, id, claim),
  ]);
  return row.results[0];
}

/** One SQLite write serializes competing reservations. Retrying keeps the original UTC day. */
async function reserve(
  db: D1Database,
  id: string,
  claim: string,
  model: string,
  now: number,
) {
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  const [result] = await db.batch([
    db
      .prepare(`UPDATE item_summaries SET reserved_at = coalesce(reserved_at, ?), model = ?
    WHERE item_id = ? AND claim_id = ? AND claim_expires_at > ?
      AND EXISTS (SELECT 1 FROM summary_settings g JOIN summary_rules r ON r.hostname = item_summaries.hostname
        WHERE g.id = 1 AND g.enabled = 1 AND r.enabled = 1 AND g.model = ?
          AND (item_summaries.reserved_at IS NOT NULL OR NOT (${quotaFull})))`)
      .bind(now, model, id, claim, now, model, day, day + DAY_MS),
    skipExcess(db, now),
  ]);
  return result.meta.changes === 1;
}

/** Only the active lease can publish or release a result, even after deletion and re-ingestion. */
export async function processSummary(
  db: D1Database,
  id: string,
  gateway: string,
  run: Runner,
  clock = Date.now,
  fetchArticle: ArticleFetch = fetch,
) {
  const claim = crypto.randomUUID();
  const job = await claimJob(db, id, claim, clock());
  if (!job) {
    return false;
  }

  // A retry clears the claim but deliberately keeps its reservation.
  async function finish(
    status: "completed" | "skipped" | "failed" | "pending",
    diagnostic: string | null,
    result?: ReturnType<typeof inferenceResult>,
  ) {
    const now = clock();
    const updated = await db
      .prepare(`UPDATE item_summaries SET status = ?, diagnostic = ?, summary = ?,
      alternate_feed_body = CASE WHEN ? = 'pending' THEN alternate_feed_body END,
      prompt_tokens = ?, completion_tokens = ?, completed_at = ?, claim_id = NULL, claim_expires_at = NULL
      WHERE item_id = ? AND claim_id = ? AND claim_expires_at > ?`)
      .bind(
        status,
        diagnostic,
        result?.text ?? null,
        status,
        result?.usage?.prompt_tokens ?? null,
        result?.usage?.completion_tokens ?? null,
        status === "pending" ? null : now,
        id,
        claim,
        now,
      )
      .run();
    return updated.meta.changes === 1 && status === "pending";
  }

  if (!job.enabled) {
    return finish("skipped", "Summaries or domain rule disabled");
  }
  if (job.overLimit) {
    return finish("skipped", "Daily limit reached");
  }
  const page = job.requiresRetrieval
    ? await retrieveArticle(job.url, job.hostname, fetchArticle)
    : undefined;
  if (page && "error" in page) {
    return finish(
      page.retry && job.attempts < MAX_ATTEMPTS ? "pending" : "failed",
      page.error,
    );
  }
  const request = prepareInference(job, page);
  if ("error" in request) {
    return finish("failed", request.error);
  }
  if (!(await reserve(db, id, claim, job.model, clock()))) {
    return finish("skipped", "Daily limit reached or summary settings changed");
  }

  let response: AiTextGenerationOutput;
  try {
    response = await run(job.model, request.input, {
      id: gateway,
      collectLog: false,
      skipCache: true,
      retries: { maxAttempts: 1 },
      requestTimeoutMs: 60_000,
    });
  } catch (error) {
    // Provider error messages can contain the prompt. Store only a fixed category.
    const status =
      error && typeof error === "object" && "status" in error
        ? error.status
        : null;
    const permanent =
      typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      status !== 408 &&
      status !== 429;
    return finish(
      permanent || job.attempts >= MAX_ATTEMPTS ? "failed" : "pending",
      "AI inference request failed",
    );
  }
  const result = inferenceResult(response);
  return result.text
    ? finish("completed", null, result)
    : finish("failed", "Invalid AI response", result);
}

/** Local development never calls a remote model, even with credentials present. */
export async function consumeSummaries(
  batch: Pick<MessageBatch<unknown>, "messages">,
  env: Pick<
    Env,
    "DB" | "AI" | "AI_GATEWAY_ID" | "DEV_MODE" | "SUMMARY_DEMO_PAGE"
  >,
) {
  const request: ArticleFetch =
    env.DEV_MODE === "true"
      ? async (url) => fixturePage(url, env.SUMMARY_DEMO_PAGE)
      : fetch;
  const run: Runner =
    env.DEV_MODE === "true"
      ? async (model, input) => fixtureInference(model, input)
      : (model, input, gateway) => env.AI.run(model, input, { gateway });
  for (const message of batch.messages) {
    if (
      typeof message.body !== "string" ||
      !/^[a-f0-9]{64}$/.test(message.body)
    ) {
      message.ack();
      continue;
    }
    try {
      if (
        await processSummary(
          env.DB,
          message.body,
          env.AI_GATEWAY_ID,
          run,
          Date.now,
          request,
        )
      ) {
        message.retry({ delaySeconds: 60 });
      } else {
        message.ack();
      }
    } catch {
      logger.warn("Summary storage unavailable", { itemId: message.body });
      message.retry({ delaySeconds: 60 });
    }
  }
}
