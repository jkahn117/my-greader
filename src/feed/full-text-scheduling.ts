import {
  available,
  MAX_ATTEMPTS,
  MAX_DISPATCH_ITEMS,
  sendItemJobs,
} from "./item-jobs";
import type { ItemQueue } from "./item-jobs";

// Polling stores resolved URLs. Leave hostname and redirect approval to the consumer.
const starred = `SELECT st.item_id FROM item_state st
  JOIN items i ON i.id = st.item_id
  JOIN subscriptions s ON s.feed_id = i.feed_id AND s.user_id = st.user_id
  WHERE st.is_starred = 1 AND i.url LIKE 'https://_%'`;
const eligible = `EXISTS (${starred} AND st.item_id = f.item_id)`;
const REDISPATCH_MS = 60 * 60_000;

/** Remember accepted batches, not failed sends. A lost message can be sent again later. */
async function sendFullText(
  db: D1Database,
  queue: ItemQueue,
  rows: Array<{ item_id: string }>,
) {
  await sendItemJobs(queue, rows, async (ids) => {
    const now = Date.now();
    await db
      .prepare(`UPDATE item_full_text SET dispatched_at = ?
      WHERE ${available} AND item_id IN (SELECT value FROM json_each(?))`)
      .bind(now, now, JSON.stringify(ids))
      .run();
  });
}

/** One write arbitrates simultaneous stars. Only a skipped job can resume, with its remaining attempts. */
function createJobs(db: D1Database, now: number, ids?: Array<string>) {
  const scope = ids ? "AND st.item_id IN (SELECT value FROM json_each(?))" : "";
  return db
    .prepare(`INSERT INTO item_full_text (item_id, created_at)
    SELECT DISTINCT stars.item_id, ? FROM (${starred} ${scope}) stars
    LEFT JOIN item_full_text f ON f.item_id = stars.item_id
    WHERE f.item_id IS NULL OR (f.status = 'skipped' AND f.attempts < ?)
    ORDER BY stars.item_id LIMIT ?
    ON CONFLICT(item_id) DO UPDATE SET status = 'pending', completed_at = NULL, dispatched_at = NULL, diagnostic = NULL
    ${ids ? "RETURNING item_id" : ""}`)
    .bind(
      now,
      ...(ids ? [JSON.stringify(ids)] : []),
      MAX_ATTEMPTS,
      MAX_DISPATCH_ITEMS,
    );
}

/** Run after the star commits. A failed send leaves the new rows pending for polling. */
export async function scheduleFullText(
  db: D1Database,
  queue: ItemQueue,
  ids: Array<string>,
) {
  const { results } = await createJobs(db, Date.now(), ids).all<{
    item_id: string;
  }>();
  await sendFullText(db, queue, results);
}

/** Backfill missing jobs and recover lost deliveries, even when no Feeds were due. */
export async function dispatchFullText(db: D1Database, queue: ItemQueue) {
  const now = Date.now();
  const [, , { results }] = await db.batch<{ item_id: string }>([
    createJobs(db, now),
    // Close abandoned work without sending ineligible IDs or granting a fourth attempt.
    db
      .prepare(`UPDATE item_full_text AS f SET
        status = CASE WHEN ${eligible} THEN 'failed' ELSE 'skipped' END,
        diagnostic = CASE WHEN ${eligible} THEN 'Final processing claim expired'
          ELSE 'No eligible star with an HTTPS article URL' END,
        completed_at = ?, claim_id = NULL, claim_expires_at = NULL
      WHERE item_id IN (
        SELECT item_id FROM item_full_text f WHERE ${available}
          AND (attempts >= ? OR NOT ${eligible}) LIMIT ?
      )`)
      .bind(now, now, MAX_ATTEMPTS, MAX_DISPATCH_ITEMS),
    db
      .prepare(`SELECT item_id FROM item_full_text f WHERE ${available}
        AND attempts < ? AND ${eligible}
        AND (dispatched_at IS NULL OR dispatched_at <= ?)
      ORDER BY dispatched_at, created_at, item_id LIMIT ?`)
      .bind(now, MAX_ATTEMPTS, now - REDISPATCH_MS, MAX_DISPATCH_ITEMS),
  ]);
  await sendFullText(db, queue, results);
}
