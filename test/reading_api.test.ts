// Reading metrics behavior tests — GET /app/api/reading backed by D1.
// Exercises the marked-read projection at the authenticated Worker request
// seam, including the GReader edit-tag writes that maintain read_at.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchApi, resetDashboard, seedFeed, seedToken } from "./fixtures/api";
import { zonedDays } from "../src/feed/reading";
import { getDb } from "../src/lib/db";
import { items, itemState, subscriptions, users } from "../src/db/schema";
import { eq } from "drizzle-orm";
import type { ReadingResponse } from "../src/shared/dashboard-api";

const DAY_MS = 24 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

const TOKEN = "reading-test-token";

const USER = "dev-user-id";

async function reading(query = "", timezone = "UTC"): Promise<ReadingResponse> {
  const res = await fetchApi(
    `/app/api/reading${query}`,
    {},
    { ...env, DISPLAY_TIMEZONE: timezone },
  );

  expect(res.status).toBe(200);

  // SAFETY: The request targets the in-process route whose handler returns ReadingResponse.
  return await res.json<ReadingResponse>();
}

/** Send a Reader mark or unmark, then inspect its receipt through Activity. */
async function editTag(itemId: string, op: "a" | "r") {
  const res = await fetchApi("/reader/api/0/edit-tag", {
    method: "POST",
    headers: { Authorization: `GoogleLogin auth=${TOKEN}` },
    body: new URLSearchParams({
      i: itemId,
      [op]: "user/-/state/com.google/read",
    }),
  });
  expect(res.status).toBe(200);
}

async function seedItem(feedId: string, fetchedAt = Date.now()) {
  const id = crypto.randomUUID();
  await getDb(env.DB).insert(items).values({ id, feedId, fetchedAt });
  return id;
}

async function seedState(
  itemId: string,
  state: {
    readAt?: number;
    isStarred?: number;
    userId?: string;
  },
) {
  await getDb(env.DB)
    .insert(itemState)
    .values({
      itemId,
      userId: state.userId ?? USER,
      isRead: state.readAt === undefined ? 0 : 1,
      isStarred: state.isStarred ?? 0,
      readAt: state.readAt ?? null,
    });
}

function utcMidnight(ms: number) {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

beforeEach(resetDashboard);

describe("GET /app/api/reading", () => {
  it("starts a midnight-gap date at its first existing local instant", () => {
    const days = zonedDays(
      Date.parse("2026-09-06T12:00:00Z"),
      2,
      "America/Santiago",
    );

    expect(days[1].start).toBe(Date.parse("2026-09-06T04:00:00Z"));
    expect(days[0].end).toBe(days[1].start);
    expect(days[1].end - days[1].start).toBe(23 * HOUR_MS);
  });

  it("validates the window and defaults to 7 days", async () => {
    const empty = await reading();
    expect(empty.days).toBe(7);
    expect(empty.daily).toHaveLength(7);
    expect(empty.markedRead).toBe(0);
    expect(empty.byFeed).toEqual([]);
    expect(empty.subscriptionCount).toBe(0);

    expect((await reading("?days=30")).daily).toHaveLength(30);

    const res = await fetchApi("/app/api/reading?days=10");
    expect(res.status).toBe(400);
  });

  it("fills sparse dates with zero and keeps totals consistent", async () => {
    const now = Date.now();
    const today = utcMidnight(now);
    const feedA = await seedFeed({ title: "A" });
    const feedB = await seedFeed({ title: "B" });

    await seedState(await seedItem(feedA), { readAt: today });
    await seedState(await seedItem(feedA), {
      readAt: today - 3 * DAY_MS + HOUR_MS,
    });
    await seedState(await seedItem(feedB), {
      readAt: today - 3 * DAY_MS + 2 * HOUR_MS,
    });
    // first-day boundary is inclusive, the instant before it is outside
    await seedState(await seedItem(feedB), { readAt: today - 6 * DAY_MS });
    await seedState(await seedItem(feedB), { readAt: today - 6 * DAY_MS - 1 });

    const body = await reading("?days=7");
    expect(body.timezone).toBe("UTC");
    expect(body.windowStart).toBe(today - 6 * DAY_MS);
    expect(body.windowEnd).toBe(today + DAY_MS);
    expect(body.daily.map((d) => d.count)).toEqual([1, 0, 0, 2, 0, 0, 1]);
    expect(body.daily.map((d) => d.partial)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(body.daily[6].date).toBe(new Date(now).toISOString().slice(0, 10));
    expect(body.markedRead).toBe(4);
    // equal counts tie-break by title
    expect(body.byFeed.map((f) => [f.title, f.count])).toEqual([
      ["A", 2],
      ["B", 2],
    ]);

    // widening the window picks up the earlier receipt
    expect((await reading("?days=14")).markedRead).toBe(5);
  });

  it("buckets days by the configured display timezone", async () => {
    const now = Date.now();
    // Tokyo is UTC+9 with no DST: local midnight is 15:00 UTC.
    const tokyoMidnight = utcMidnight(now + 9 * HOUR_MS) - 9 * HOUR_MS;
    const feed = await seedFeed({ title: "Tz" });
    await seedState(await seedItem(feed), { readAt: tokyoMidnight - 1000 });
    await seedState(await seedItem(feed), {
      readAt: Math.min(now, tokyoMidnight + 1000),
    });

    const tokyo = await reading("?days=7", "Asia/Tokyo");
    expect(tokyo.timezone).toBe("Asia/Tokyo");
    expect(tokyo.windowEnd).toBe(tokyoMidnight + DAY_MS);
    expect(tokyo.daily.slice(-2).map((d) => d.count)).toEqual([1, 1]);
    expect(tokyo.daily[6].date).toBe(
      new Date(now + 9 * HOUR_MS).toISOString().slice(0, 10),
    );

    // in UTC both receipts fall on the same calendar day
    const utc = await reading("?days=7", "UTC");
    expect(utc.daily.filter((d) => d.count > 0).map((d) => d.count)).toEqual([
      2,
    ]);

    // An invalid zone falls back to UTC and keeps both diagnostics in one event.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fallback = await reading("?days=7", "Not/AZone");
      expect(fallback.timezone).toBe("UTC");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
        level: "warn",
        route: "/app/api/reading",
        status: 200,
        requestLogs: [
          {
            level: "warn",
            message: "invalid DISPLAY_TIMEZONE — falling back to UTC",
          },
          { level: "info", message: "reading metrics served" },
        ],
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("uses the latest mark-read receipt and drops unread items", async () => {
    await seedToken(TOKEN);
    const feed = await seedFeed();
    const reread = await seedItem(feed);
    const unread = await seedItem(feed);

    // stale earlier receipt outside the window, then a fresh mark-read
    await seedState(reread, { readAt: Date.now() - 20 * DAY_MS });
    expect((await reading()).markedRead).toBe(0);
    await editTag(reread, "a");
    await editTag(unread, "a");
    expect((await reading()).markedRead).toBe(2);
    await editTag(unread, "r");

    const body = await reading();
    expect(body.markedRead).toBe(1);
    expect(body.daily[6].count).toBe(1);

    const [row] = await getDb(env.DB)
      .select()
      .from(itemState)
      .where(eq(itemState.itemId, unread));

    expect(row.isRead).toBe(0);
    expect(row.readAt).toBeNull();
  });

  it("stamps receipts for mark-all-as-read", async () => {
    await seedToken(TOKEN);
    const feed = await seedFeed();
    await seedItem(feed);
    await seedItem(feed);

    const res = await fetchApi("/reader/api/0/mark-all-as-read", {
      method: "POST",
      headers: { Authorization: `GoogleLogin auth=${TOKEN}` },
      body: new URLSearchParams({ s: "user/-/state/com.google/reading-list" }),
    });

    expect(res.status).toBe(200);
    expect((await reading()).markedRead).toBe(2);
  });

  it("scopes to the user's current subscriptions", async () => {
    const now = Date.now();
    await getDb(env.DB)
      .insert(users)
      .values({ id: "other-user", email: "other@example.com", createdAt: 0 });
    const shared = await seedFeed({ title: "Shared" });
    await getDb(env.DB).insert(subscriptions).values({
      id: crypto.randomUUID(),
      userId: "other-user",
      feedId: shared,
    });

    const othersOnly = await seedFeed({
      title: "Others",
      userId: "other-user",
    });

    const unsubscribed = await seedFeed({ title: "Gone", userId: null });
    const dead = await seedFeed({ title: "Dead", deactivatedAt: now - DAY_MS });

    const sharedItem = await seedItem(shared);
    await seedState(sharedItem, {
      readAt: now - HOUR_MS,
      userId: "other-user",
    });
    await seedState(await seedItem(othersOnly), {
      readAt: now - HOUR_MS,
      userId: "other-user",
      isStarred: 1,
    });
    await seedState(await seedItem(unsubscribed), {
      readAt: now - HOUR_MS,
      isStarred: 1,
    });
    await seedState(await seedItem(dead), { readAt: now - HOUR_MS });

    const body = await reading();
    expect(body.subscriptionCount).toBe(2);
    expect(body.markedRead).toBe(1);
    expect(body.starredCount).toBe(0);
    expect(body.byFeed).toEqual([
      expect.objectContaining({ title: "Dead", deactivated: true, count: 1 }),
    ]);
  });

  it("counts retained starred items and reports starred separately", async () => {
    const now = Date.now();
    const feed = await seedFeed({ title: "Stars" });
    // fetched long before the retention cutoff but kept because it is starred
    const retained = await seedItem(feed, now - 120 * DAY_MS);
    await seedState(retained, { readAt: now - HOUR_MS, isStarred: 1 });
    // starred but unread: supporting metric only, never a marked-read count
    await seedState(await seedItem(feed), { isStarred: 1 });

    const body = await reading();
    expect(body.markedRead).toBe(1);
    expect(body.starredCount).toBe(2);
    expect(body.retentionDays).toBeGreaterThan(0);
  });
});
