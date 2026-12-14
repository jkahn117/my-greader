import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { cycleRuns, feeds, subscriptions, users } from "../../../src/db/schema";
import { createFeedPoller } from "../../../src/feed/poll";
import type { FeedTransport, PollObserver } from "../../../src/feed/poll";
import { getDb } from "../../../src/lib/db";

export const NOW = Date.UTC(2024, 5, 1, 12);
export const db = getDb(env.DB);
export const feedUrl = "https://feeds.example.test/notes/feed.xml";
export const userId = "dev-user-id";

/** Start with a single due Feed visible in the development dashboard. */
export async function seedFeed() {
  await env.DB.exec(`DELETE FROM item_state;
    DELETE FROM api_tokens;
    DELETE FROM subscriptions;
    DELETE FROM items;
    DELETE FROM summary_rules;
    UPDATE summary_settings SET enabled = 0;
    DELETE FROM feed_poll_attempts;
    DELETE FROM feeds;
    DELETE FROM cycle_runs;
    DELETE FROM users;`);
  await db
    .insert(users)
    .values({ id: userId, email: "reader@example.test", createdAt: NOW });
  await db.insert(feeds).values({ id: "feed", feedUrl });
  await db.insert(subscriptions).values({ id: "sub", userId, feedId: "feed" });
}

export function rss(body: string) {
  return `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>News</title>${body}</channel></rss>`;
}

export function readFeed() {
  return db.select().from(feeds).where(eq(feeds.id, "feed")).get();
}

/** Reusing the Cycle Run ID simulates a retry of the same logical attempt. */
export async function poll(
  response: string | Response | FeedTransport["get"],
  cycleRunId = "first",
  now = NOW,
  publish: PollObserver["publish"] = () => {},
) {
  await db
    .insert(cycleRuns)
    .values({
      id: cycleRunId,
      ranAt: now,
      startedAt: now,
      triggerReason: "scheduled",
      status: "running",
    })
    .onConflictDoNothing();
  const feed = await readFeed();
  if (!feed) {
    throw new Error("Missing fixture Feed");
  }
  const get =
    typeof response === "function"
      ? response
      : async () =>
          typeof response === "string" ? new Response(response) : response;
  return createFeedPoller(env.DB, { get }, { publish }, () => now).poll(feed, {
    cycleRunId,
    attemptId: `${cycleRunId}:feed`,
  });
}
