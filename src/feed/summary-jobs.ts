import { fixtureInference, fixturePage } from "./summary-fixtures";
import { retrieveArticle } from "./article";
import type { ArticleFetch } from "./article";
import { createLogger } from "@workers-powertools/logger";
import type { Logger } from "@workers-powertools/logger";
import { selectedModel, summaryModels } from "../shared/summary-settings";
import { prepareInference } from "./summary-inference";
import type { SummarySource } from "./summary-inference";
import { modelRequest } from "./summary-model";
import type {
  ModelResponse,
  SummaryInput,
  SummaryResult,
} from "./summary-model";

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
) => Promise<ModelResponse>;
interface SummaryAI {
  run(
    model: string,
    input: SummaryInput,
    options: { gateway: GatewayOptions },
  ): Promise<ModelResponse>;
}
interface Job extends SummarySource {
  model: string;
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
  savedModel: string,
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
      .bind(now, model, id, claim, now, savedModel, day, day + DAY_MS),
    skipExcess(db, now),
  ]);
  return result.meta.changes === 1;
}

// Fixed labels only: Workers AI and AI Gateway descriptions can echo the prompt.
// https://developers.cloudflare.com/workers-ai/platform/errors/
// https://developers.cloudflare.com/ai-gateway/reference/troubleshooting/
const inferenceReasons = new Map<number, string>([
  [2002, "Model execution failed"],
  [2005, "No response from provider"],
  [2009, "Provider credentials rejected"],
  [2021, "AI Gateway payment error"],
  [2042, "AI Gateway not enabled for this account"],
  [2044, "Provider credentials required"],
  [2049, "Unified Billing unavailable for this request"],
  [2052, "Insufficient AI Gateway credits"],
  [3003, "Incomplete request"],
  [3006, "Request too large"],
  [3007, "Request timed out"],
  [3008, "Request aborted"],
  [3023, "Account blocked"],
  [3036, "Daily Workers AI allocation exhausted"],
  [3040, "Model temporarily out of capacity"],
  [3041, "Account cannot access this model"],
  [3042, "Invalid model ID"],
  [5004, "Invalid input data"],
  [5007, "Model or task not found"],
  [5016, "Model terms not accepted"],
  [5018, "Account cannot access this model"],
  [5028, "Model deprecated"],
  [5035, "Model requires a Workers Paid plan"],
  [7003, "AI Gateway rejected the request"],
]);

/** The AI binding prefixes its error message with a code, often without an HTTP status. */
function inferenceFailure(error: unknown) {
  const status =
    error && typeof error === "object" && "status" in error
      ? error.status
      : null;
  const httpStatus =
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 599
      ? status
      : null;
  const match =
    error instanceof Error
      ? /^(?:AiGatewayError: )?(\d{4}):/.exec(error.message)
      : null;
  const providerCode = match ? Number(match[1]) : null;
  const details = [];
  if (httpStatus) {
    details.push(`HTTP ${httpStatus}`);
  }
  if (providerCode) {
    details.push(
      `${inferenceReasons.get(providerCode) ?? "Cloudflare error"} (${providerCode})`,
    );
  } else if (error instanceof Error && error.name === "TimeoutError") {
    details.push("Request timed out");
  } else if (error instanceof Error && error.name === "AbortError") {
    details.push("Request aborted");
  }
  const diagnostic = `AI inference failed: ${details.join(", ") || "No provider code or HTTP status returned"}`;
  return { httpStatus, providerCode, diagnostic };
}

/** Only the active lease can publish or release a result, even after deletion and re-ingestion. */
export async function processSummary(
  env: { DB: D1Database; AI_GATEWAY_ID: string; AI_SUMMARY_MODELS: string },
  id: string,
  run: Runner,
  clock = Date.now,
  fetchArticle: ArticleFetch = fetch,
  log?: Logger,
) {
  const db = env.DB;
  const claim = crypto.randomUUID();
  const job = await claimJob(db, id, claim, clock());
  if (!job) {
    log?.set({ outcome: "not_claimed" });
    return false;
  }
  const model = selectedModel(summaryModels(env.AI_SUMMARY_MODELS), job.model);
  log?.set({
    job: { hostname: job.hostname, attempt: job.attempts },
    requiresRetrieval: job.requiresRetrieval === 1,
    model,
  });

  // A retry clears the claim but deliberately keeps its reservation.
  async function finish(
    status: "completed" | "skipped" | "failed" | "pending",
    diagnostic: string | null,
    result?: SummaryResult,
  ) {
    const prompt = result?.usage?.prompt_tokens ?? null;
    const completion = result?.usage?.completion_tokens ?? null;
    log?.set({ diagnostic, tokens: { prompt, completion } });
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
        prompt,
        completion,
        status === "pending" ? null : now,
        id,
        claim,
        now,
      )
      .run();
    const outcome =
      updated.meta.changes !== 1
        ? "not_claimed"
        : status === "pending"
          ? "retry"
          : status;
    log?.set({ outcome });
    return outcome === "retry";
  }

  if (!job.enabled) {
    return finish("skipped", "Summaries or domain rule disabled");
  }
  if (job.overLimit) {
    return finish("skipped", "Daily limit reached");
  }
  if (!model) {
    return finish(
      "failed",
      "Missing or invalid AI_SUMMARY_MODELS configuration",
    );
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
  if (!(await reserve(db, id, claim, job.model, model, clock()))) {
    return finish("skipped", "Daily limit reached or summary settings changed");
  }

  const { input, read } = modelRequest(
    model,
    request.instructions,
    request.article,
  );
  let response: ModelResponse;
  try {
    response = await run(model, input, {
      id: env.AI_GATEWAY_ID,
      collectLog: false,
      skipCache: true,
      retries: { maxAttempts: 1 },
      requestTimeoutMs: 60_000,
    });
  } catch (error) {
    const failure = inferenceFailure(error);
    const { httpStatus } = failure;
    const permanent =
      (failure.providerCode !== null &&
        [2009, 2021, 2042, 2044, 2049, 2052, 5028].includes(
          failure.providerCode,
        )) ||
      (httpStatus !== null &&
        httpStatus < 500 &&
        httpStatus !== 408 &&
        httpStatus !== 429);
    const retry = !permanent && job.attempts < MAX_ATTEMPTS;
    log?.warn("AI inference request failed", {
      providerCode: failure.providerCode,
      httpStatus,
    });
    return finish(retry ? "pending" : "failed", failure.diagnostic);
  }
  const result = read(response);
  return result.text
    ? finish("completed", null, result)
    : finish("failed", "Invalid AI response", result);
}

/** Local development never calls a remote model, even with credentials present. */
export async function consumeSummaries(
  batch: Pick<MessageBatch<unknown>, "messages">,
  env: Pick<
    Env,
    | "DB"
    | "AI_GATEWAY_ID"
    | "AI_SUMMARY_MODELS"
    | "DEV_MODE"
    | "SUMMARY_DEMO_PAGE"
  > & { AI: SummaryAI },
  ctx: ExecutionContext,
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
    const log = createLogger({
      service: "my-greader",
      operation: "summarizeItem",
      env,
      ctx,
    });
    log.set({ delivery: { attempts: message.attempts } });
    try {
      const id = message.body;
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) {
        log.set({ outcome: "invalid_body" });
        message.ack();
        continue;
      }
      log.set({ item: { id } });
      if (await processSummary(env, id, run, Date.now, request, log)) {
        message.retry({ delaySeconds: 60 });
      } else {
        message.ack();
      }
    } catch (error) {
      log.set({ outcome: "retry", diagnostic: "Summary storage unavailable" });
      log.error("Summary storage unavailable", {
        error,
        fix: "Check the D1 binding and database availability.",
      });
      message.retry({ delaySeconds: 60 });
    } finally {
      log.emit();
    }
  }
}
