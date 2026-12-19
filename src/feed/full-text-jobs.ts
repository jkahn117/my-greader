import { articleUrl, MAX_ARTICLE_BYTES, retrieveArticle } from "./article";
import type { ArticleFetch } from "./article";
import { extractArticle } from "./article-extraction";
import { fixtureFullTextPage } from "./full-text-fixtures";
import {
  available,
  consumeItemJobs,
  createItemClaim,
  failureStatus,
  MAX_ATTEMPTS,
} from "./item-jobs";
import type { ItemClaim, JobOutcome } from "./item-jobs";

const owned = "status = 'processing' AND claim_id = ? AND claim_expires_at > ?";
// Run first in both transactions. Clearing the claim also fences the following write.
const skipIneligible = `UPDATE item_full_text SET status = 'skipped', completed_at = ?,
    diagnostic = 'No subscribed User has starred this Item', claim_id = NULL, claim_expires_at = NULL
  WHERE item_id = ? AND NOT EXISTS (
    SELECT 1 FROM items i JOIN item_state st ON st.item_id = i.id
    JOIN subscriptions s ON s.feed_id = i.feed_id AND s.user_id = st.user_id
    WHERE i.id = item_full_text.item_id AND st.is_starred = 1
  )`;

interface Job {
  url: string | null;
  content: string | null;
  attempts: number;
}

/** Claim only existing work. A crash on the last attempt cannot grant another fetch. */
async function claimJob(
  db: D1Database,
  id: string,
  { id: claim, now, expiresAt }: ItemClaim,
) {
  const [, , , row] = await db.batch<Job>([
    db.prepare(`${skipIneligible} AND ${available}`).bind(now, id, now),
    db
      .prepare(`UPDATE item_full_text SET status = 'failed', completed_at = ?,
        diagnostic = 'Final processing claim expired', claim_id = NULL, claim_expires_at = NULL
      WHERE item_id = ? AND attempts >= ? AND ${available}`)
      .bind(now, id, MAX_ATTEMPTS, now),
    db
      .prepare(`UPDATE item_full_text SET status = 'processing', claim_id = ?, claim_expires_at = ?,
        dispatched_at = NULL, attempts = attempts + 1
      WHERE item_id = ? AND ${available}`)
      .bind(claim, expiresAt, id, now),
    db
      .prepare(`SELECT i.url, i.content, f.attempts FROM item_full_text f JOIN items i ON i.id = f.item_id
      WHERE f.item_id = ? AND f.claim_id = ?`)
      .bind(id, claim),
  ]);
  return row.results[0];
}

/** Fetch once per claim, independently of any User's summary settings or AI quota. */
export async function processFullText(
  db: D1Database,
  id: string,
  fetchArticle: ArticleFetch,
  clock = Date.now,
): Promise<JobOutcome> {
  const claim = createItemClaim(clock());
  const job = await claimJob(db, id, claim);
  if (!job) {
    return "ack";
  }

  // An unstar or unsubscribe during retrieval must prevent both publication and retries.
  async function finish(
    status: "pending" | "failed" | "completed",
    diagnostic: string | null,
    content: string | null = null,
    bytes: number | null = null,
  ): Promise<JobOutcome> {
    const now = clock();
    const [, updated] = await db.batch([
      db.prepare(`${skipIneligible} AND ${owned}`).bind(now, id, claim.id, now),
      db
        .prepare(`UPDATE item_full_text SET status = ?, diagnostic = ?, content = ?, content_bytes = ?,
          completed_at = ?, claim_id = NULL, claim_expires_at = NULL
        WHERE item_id = ? AND ${owned}`)
        .bind(
          status,
          diagnostic,
          content,
          bytes,
          status === "pending" ? null : now,
          id,
          claim.id,
          now,
        ),
    ]);
    return updated.meta.changes === 1 && status === "pending" ? "retry" : "ack";
  }

  const host = articleUrl(job.url)?.hostname.replace(/\.$/, "") ?? "";
  const page = await retrieveArticle(job.url, host, fetchArticle);
  if ("error" in page) {
    return finish(failureStatus(job.attempts, page.retry === true), page.error);
  }

  const result = extractArticle("html", job.content, page);
  if ("error" in result) {
    return finish("failed", result.error);
  }
  const bytes = new TextEncoder().encode(result.content).length;
  if (bytes > MAX_ARTICLE_BYTES) {
    return finish(
      "failed",
      `Extracted article exceeds the ${MAX_ARTICLE_BYTES}-byte limit`,
    );
  }
  return finish("completed", null, result.content, bytes);
}

/** Local deliveries can use only scripted pages, never a publisher response. */
export async function consumeFullText(
  batch: Pick<MessageBatch<unknown>, "messages">,
  env: Pick<Env, "DB" | "DEV_MODE">,
  ctx: ExecutionContext,
) {
  const request = env.DEV_MODE === "true" ? fixtureFullTextPage : fetch;
  await consumeItemJobs(
    batch,
    env,
    ctx,
    "retrieveFullText",
    (id) => processFullText(env.DB, id, request),
    "Full-text processing or delivery failed",
  );
}
