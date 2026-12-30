import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker from "../../src/index";
import {
  apiTokens,
  cycleRuns,
  feedPollAttempts,
  feeds,
  subscriptions,
  users,
} from "../../src/db/schema";
import { sha256 } from "../../src/lib/crypto";
import { getDb } from "../../src/lib/db";

/** Exercise the Worker route and finish deferred work before inspecting D1. */
export async function fetchApi(
  path: string,
  init?: RequestInit,
  bindings: Parameters<typeof worker.fetch>[1] = env,
) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(new URL(path, "http://localhost"), init),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

/** Clear related rows in foreign-key order between tests in the same test file. */
export async function resetDashboard() {
  await env.DB.exec(`
    DELETE FROM item_state;
    DELETE FROM items;
    DELETE FROM item_directory;
    DELETE FROM feed_poll_attempts;
    DELETE FROM cycle_runs;
    DELETE FROM api_tokens;
    DELETE FROM subscriptions;
    DELETE FROM feeds;
    DELETE FROM users;
  `);
  await getDb(env.DB)
    .insert(users)
    .values({ id: "dev-user-id", email: "dev@localhost", createdAt: 1 });
}

/** Give a seeded User a real API Token for Reader requests. */
export async function seedToken(raw: string, userId = "dev-user-id") {
  await getDb(env.DB)
    .insert(apiTokens)
    .values({
      id: crypto.randomUUID(),
      userId,
      name: "Reader",
      tokenHash: await sha256(raw),
      createdAt: 1,
    });
}

/** Seed a subscribed Feed, or pass a null userId to leave it unsubscribed. */
export async function seedFeed({
  userId = "dev-user-id",
  folder,
  ...feed
}: Partial<typeof feeds.$inferInsert> & {
  userId?: string | null;
  folder?: string;
} = {}) {
  const db = getDb(env.DB);
  const feedId = feed.id ?? crypto.randomUUID();
  await db.insert(feeds).values({
    id: feedId,
    feedUrl: `https://${feedId}.example.org/feed`,
    ...feed,
  });
  if (userId !== null) {
    await db
      .insert(subscriptions)
      .values({ id: crypto.randomUUID(), userId, feedId, folder });
  }
  return feedId;
}

/** Seed durable evidence with its parent Cycle Run. A null outcome is still running. */
export async function seedAttempt(
  feedId: string,
  {
    startedAt,
    outcome = "unchanged",
    id = crypto.randomUUID(),
    ...fields
  }: Omit<
    typeof feedPollAttempts.$inferInsert,
    "id" | "feedId" | "cycleRunId"
  > & { id?: string },
) {
  const db = getDb(env.DB);
  const cycleRunId = `run-${id}`;
  await db.insert(cycleRuns).values({
    id: cycleRunId,
    ranAt: startedAt,
    status: outcome === null ? "running" : "completed",
    outcome: outcome === null ? null : "completed",
  });
  await db.insert(feedPollAttempts).values({
    id,
    feedId,
    cycleRunId,
    startedAt,
    outcome,
    completedAt: outcome === null ? null : startedAt + 100,
    ...fields,
  });
  return id;
}
