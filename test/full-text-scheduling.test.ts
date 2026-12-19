import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import { itemFullText, items, subscriptions, users } from "../src/db/schema";
import { processFullText } from "../src/feed/full-text-jobs";
import { dispatchFullText } from "../src/feed/full-text-scheduling";
import { getDb } from "../src/lib/db";
import { runFeedPollingWorkflow } from "../src/workflows/feed_polling";
import { fetchApi, resetDashboard, seedFeed, seedToken } from "./fixtures/api";

const id = "a".repeat(64);
const url = "https://example.org/story";

beforeEach(async () => {
  await resetDashboard();
  await seedToken("local");
  const feedId = await seedFeed({
    id: "feed",
    nextPollAt: Date.now() + 60_000,
  });
  await getDb(env.DB).insert(items).values({ id, feedId, url });
});

/** Capture the Item IDs without starting a consumer during scheduling assertions. */
function captureQueue() {
  const batches: Array<Array<string>> = [];
  const sendBatch = vi.fn<Queue<string>["sendBatch"]>(async (messages) => {
    batches.push(Array.from(messages, ({ body }) => body));
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
  });
  return { batches, sendBatch, metrics: vi.fn(), send: vi.fn() };
}

/** Send a real Current-style edit and drain its deferred work before reading D1. */
async function star(queue: Queue<string>, token = "local", ids = [id]) {
  const body = new URLSearchParams({ a: "user/-/state/com.google/starred" });
  for (const item of ids) {
    body.append("i", item);
  }
  const response = await fetchApi(
    "/api/greader.php/reader/api/0/edit-tag",
    {
      method: "POST",
      headers: { Authorization: `GoogleLogin auth=${token}` },
      body,
    },
    { ...env, FULL_TEXT_QUEUE: queue },
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("OK");
}

it("schedules one shared job for repeated and concurrent stars and ignores unmatched IDs", async () => {
  const db = getDb(env.DB);
  await db
    .insert(users)
    .values({ id: "other", email: "other@example.org", createdAt: 1 });
  await seedToken("other", "other");
  const queue = captureQueue();
  await star(queue, "other", [id, "b".repeat(64)]);
  expect(await db.select().from(itemFullText)).toEqual([]);
  await db
    .insert(subscriptions)
    .values({ id: "other", userId: "other", feedId: "feed" });
  await Promise.all([
    star(queue, "local", [id, `tag:google.com,2005:reader/item/${id}`]),
    star(queue, "other"),
  ]);
  const missingLink = "c".repeat(64);
  await db.insert(items).values({ id: missingLink, feedId: "feed" });
  await star(queue, "local", [id, missingLink]);
  expect(queue.batches).toEqual([[id]]);
  expect(await db.select().from(itemFullText)).toMatchObject([
    { itemId: id, attempts: 0, status: "pending" },
  ]);

  await processFullText(
    env.DB,
    id,
    async () => new Response("A complete story."),
  );
  await star(queue);
  await dispatchFullText(env.DB, queue);
  expect(queue.batches).toEqual([[id]]);
  expect(await db.select().from(itemFullText)).toMatchObject([
    { itemId: id, attempts: 1, status: "completed" },
  ]);
});

it("resumes work skipped after the last star disappeared but never resets the attempt budget", async () => {
  const queue = captureQueue();
  await star(queue);
  await processFullText(env.DB, id, async () => {
    await env.DB.exec("UPDATE item_state SET is_starred = 0");
    return new Response(null, { status: 503 });
  });
  await star(queue);
  expect(queue.batches).toEqual([[id], [id]]);
  expect(await getDb(env.DB).select().from(itemFullText).get()).toMatchObject({
    status: "pending",
    attempts: 1,
    diagnostic: null,
    completedAt: null,
  });
  await env.DB.exec(
    "UPDATE item_full_text SET status = 'skipped', attempts = 3",
  );
  await star(queue);
  await dispatchFullText(env.DB, queue);
  expect(queue.batches).toHaveLength(2);
});

it("keeps both stars across scheduling and send failures and repairs them after an empty cycle", async () => {
  const second = "b".repeat(64);
  await getDb(env.DB).insert(items).values({ id: second, feedId: "feed", url });
  const queue = captureQueue();
  await env.DB.prepare(`CREATE TRIGGER fail_schedule BEFORE INSERT ON item_full_text
    BEGIN SELECT RAISE(ABORT, 'unavailable'); END`).run();
  try {
    await star(queue);
  } finally {
    await env.DB.exec("DROP TRIGGER fail_schedule");
  }
  queue.sendBatch.mockRejectedValueOnce(new Error("offline"));
  await star(queue, "local", [second]);
  expect(await getDb(env.DB).select().from(itemFullText)).toMatchObject([
    { itemId: second, status: "pending" },
  ]);
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM item_state WHERE is_starred = 1",
    ).first("n"),
  ).toBe(2);

  const summaries = captureQueue();
  summaries.sendBatch.mockRejectedValue(new Error("offline"));
  await env.DB.prepare(`INSERT INTO item_summaries (item_id, hostname, requires_retrieval, created_at)
    VALUES (?, 'example.org', 1, 1)`)
    .bind(id)
    .run();
  await runFeedPollingWorkflow(
    { ...env, SUMMARY_QUEUE: summaries, FULL_TEXT_QUEUE: queue },
    {
      instanceId: "empty",
      workflowName: "feed-polling",
      timestamp: new Date(),
      payload: { triggerReason: "scheduled" },
    },
    { do: (_, run) => run() },
  );
  expect(summaries.sendBatch).toHaveBeenCalledOnce();
  expect(queue.batches.flat().sort()).toEqual([id, second]);
  expect(
    await env.DB.prepare("SELECT outcome FROM cycle_runs").first("outcome"),
  ).toBe("empty");
});

it("requeues only eligible expired claims with attempts left", async () => {
  const db = getDb(env.DB);
  const [expired, active, spent, failed, unsubscribed] = [
    "a",
    "b",
    "c",
    "d",
    "e",
  ].map((c) => c.repeat(64));
  const other = await seedFeed({ id: "other", userId: null });
  await db.insert(items).values(
    [active, spent, failed, unsubscribed].map((itemId) => ({
      id: itemId,
      feedId: itemId === unsubscribed ? other : "feed",
      url,
    })),
  );
  await env.DB.exec(
    "INSERT INTO item_state (item_id,user_id,is_starred) SELECT id,'dev-user-id',1 FROM items",
  );
  const claim = {
    createdAt: 1,
    status: "processing",
    claimId: "old",
    claimExpiresAt: 1,
    attempts: 1,
  } as const;
  await db.insert(itemFullText).values([
    { ...claim, itemId: expired },
    { ...claim, itemId: active, claimExpiresAt: Date.now() + 60_000 },
    { ...claim, itemId: spent, attempts: 3 },
    { itemId: failed, createdAt: 1, status: "failed" },
    { ...claim, itemId: unsubscribed, attempts: 3 },
  ]);
  const queue = captureQueue();
  await star(queue, "local", [failed]);
  await dispatchFullText(env.DB, queue);
  expect(queue.batches).toEqual([[expired]]);
  expect(
    await db.select().from(itemFullText).orderBy(itemFullText.itemId),
  ).toMatchObject([
    { status: "processing", attempts: 1 },
    { status: "processing", claimId: "old" },
    { status: "failed", claimId: null },
    { status: "failed" },
    { status: "skipped" },
  ]);
});

it("limits backfill writes and sends and reaches the next star after a full batch", async () => {
  await env.DB.prepare(`WITH RECURSIVE ids(n) AS (
    SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 1000
  ) INSERT INTO items (id, feed_id, url) SELECT printf('%064x', n), 'feed', ? FROM ids`)
    .bind(url)
    .run();
  await env.DB.exec(
    "INSERT INTO item_state (item_id,user_id,is_starred) SELECT id,'dev-user-id',1 FROM items",
  );
  const queue = captureQueue();
  await dispatchFullText(env.DB, queue);
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM item_full_text").first("n"),
  ).toBe(1000);
  expect(new Set(queue.batches.flat()).size).toBe(1000);
  // Leave the first 1,000 deliveries in flight while the next cycle backfills.
  queue.batches.length = 0;
  await dispatchFullText(env.DB, queue);
  expect(queue.batches).toEqual([[id]]);
  // A lost message becomes eligible for recovery after the dispatch timeout.
  await env.DB.prepare(
    "UPDATE item_full_text SET dispatched_at = 1 WHERE item_id = ?",
  )
    .bind(id)
    .run();
  await dispatchFullText(env.DB, queue);
  expect(queue.batches).toEqual([[id], [id]]);
});
