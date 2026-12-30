import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiTokens,
  cycleRuns,
  feedPollAttempts,
  feeds,
  itemDirectory,
  items,
  itemState,
  itemSummaries,
  users,
} from "../src/db/schema";
import { createRetentionManager } from "../src/feed/retention";
import worker from "../src/index";
import { getDb } from "../src/lib/db";

const NOW = Date.UTC(2026, 3, 6, 3);
const DAY_MS = 86_400_000;
const db = getDb(env.DB);

beforeEach(async () => {
  await env.DB.exec(`DELETE FROM item_state;
    DELETE FROM items;
    DELETE FROM item_directory;
    DELETE FROM feed_poll_attempts;
    DELETE FROM cycle_runs;
    DELETE FROM feeds;
    DELETE FROM api_tokens;
    DELETE FROM users;`);
  await db
    .insert(feeds)
    .values({ id: "feed", feedUrl: "https://example.test/rss" });
});
afterEach(() => vi.restoreAllMocks());

describe("Daily retention", () => {
  it("applies the configured Item window, protects shared stars and expires history and revoked tokens", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const boundary = NOW - 30 * DAY_MS;
    const expired = boundary - 1;
    await db.insert(users).values([
      { id: "reader", email: "reader@example.test", createdAt: 0 },
      { id: "saver", email: "saver@example.test", createdAt: 0 },
    ]);
    await db.insert(apiTokens).values(
      [
        { id: "active", revokedAt: null },
        { id: "recent", revokedAt: NOW - 6 * DAY_MS },
        { id: "expired", revokedAt: NOW - 7 * DAY_MS },
      ].map((token) => ({
        ...token,
        userId: "reader",
        name: token.id,
        tokenHash: token.id,
        createdAt: 0,
      })),
    );
    await db.insert(cycleRuns).values([
      { id: "past", ranAt: expired },
      { id: "keep", ranAt: boundary },
    ]);
    await db.insert(feedPollAttempts).values([
      { id: "old", cycleRunId: "past", feedId: "feed", startedAt: expired },
      {
        id: "current",
        cycleRunId: "keep",
        feedId: "feed",
        startedAt: boundary,
      },
    ]);
    await db
      .update(feeds)
      .set({ pollOwnerAttemptId: "old", pollLeaseExpiresAt: expired });
    await db.insert(items).values([
      {
        id: "saved",
        feedId: "feed",
        fetchedAt: expired,
        firstIngestionAttemptId: "old",
      },
      { id: "remove", feedId: "feed", fetchedAt: NOW - 8 * DAY_MS },
      {
        id: "recent",
        feedId: "feed",
        fetchedAt: NOW - 6 * DAY_MS,
        firstIngestionAttemptId: "current",
      },
    ]);
    await db.insert(itemState).values([
      { itemId: "saved", userId: "reader", isRead: 1 },
      { itemId: "saved", userId: "saver", isStarred: 1 },
      { itemId: "remove", userId: "reader", isRead: 1 },
    ]);
    await db.insert(itemSummaries).values(
      ["saved", "remove"].map((itemId) => ({
        itemId,
        hostname: "example.test",
        requiresRetrieval: 0,
        createdAt: expired,
      })),
    );

    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.scheduled(
      { cron: "0 3 * * *" },
      { ...env, ITEM_RETENTION_DAYS: "7" },
      createExecutionContext(),
    );

    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({
      level: "info",
      operation: "weeklyCleanup",
      itemRetentionDays: 7,
      purgedTokens: 1,
      statesDeleted: 1,
      cycleRunsDeleted: 1,
      itemsBacklogRemaining: false,
      cycleRunsBacklogRemaining: false,
    });
    expect(
      await db.select().from(apiTokens).orderBy(apiTokens.id),
    ).toMatchObject([{ id: "active" }, { id: "recent" }]);
    expect(await db.select().from(itemDirectory)).toEqual([
      {
        id: "remove",
        feedId: "feed",
        url: null,
        title: null,
        publishedAt: null,
      },
    ]);
    expect(await db.select().from(items).orderBy(items.id)).toMatchObject([
      { id: "recent", firstIngestionAttemptId: "current" },
      { id: "saved", firstIngestionAttemptId: null },
    ]);
    expect(
      await db.select().from(itemState).orderBy(itemState.userId),
    ).toMatchObject([
      { itemId: "saved", userId: "reader", isRead: 1, isStarred: 0 },
      { itemId: "saved", userId: "saver", isRead: 0, isStarred: 1 },
    ]);
    expect(await db.select().from(itemSummaries)).toMatchObject([
      { itemId: "saved" },
    ]);
    expect(await db.select().from(cycleRuns)).toMatchObject([{ id: "keep" }]);
    expect(await db.select().from(feedPollAttempts)).toMatchObject([
      { id: "current" },
    ]);
    expect(await db.select().from(feeds)).toMatchObject([
      { pollOwnerAttemptId: null, pollLeaseExpiresAt: null },
    ]);
    expect(
      (await env.DB.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("reports remaining eligible backlog after the per-run caps, then drains it", async () => {
    await env.DB.prepare(`WITH RECURSIVE n(i) AS (
      SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 10001
    ) INSERT INTO items (id, feed_id, fetched_at) SELECT i, 'feed', 0 FROM n`).run();
    await env.DB.prepare(`WITH RECURSIVE n(i) AS (
      SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 401
    ) INSERT INTO cycle_runs (id, ran_at) SELECT i, 0 FROM n`).run();
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await worker.scheduled(
      { cron: "0 3 * * *" },
      { ...env, ITEM_RETENTION_DAYS: "30" },
      createExecutionContext(),
    );

    expect(output).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
      level: "warn",
      operation: "weeklyCleanup",
      purgedTokens: 0,
      itemsDeleted: 10_000,
      statesDeleted: 0,
      cycleRunsDeleted: 400,
      itemsBacklogRemaining: true,
      cycleRunsBacklogRemaining: true,
    });
    expect(await createRetentionManager(env.DB).purge(30)).toEqual({
      itemsDeleted: 1,
      statesDeleted: 0,
      cycleRunsDeleted: 1,
      itemsBacklogRemaining: false,
      cycleRunsBacklogRemaining: false,
    });
  });
});
