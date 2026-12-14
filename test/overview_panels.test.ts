import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createActivityReader } from "../src/feed/activity";
import { createFeedHistory } from "../src/feed/history";
import { getDb } from "../src/lib/db";
import { cycleRuns, items, itemState, users } from "../src/db/schema";
import type { OverviewPanelsResponse } from "../src/shared/dashboard-api";
import {
  fetchApi,
  resetDashboard,
  seedAttempt,
  seedFeed,
} from "./fixtures/api";

async function fetchPanels(timezone = "UTC") {
  const response = await fetchApi(
    "/app/api/overview/panels",
    {},
    { ...env, DISPLAY_TIMEZONE: timezone },
  );
  expect(response.status).toBe(200);
  return response.json<OverviewPanelsResponse>();
}

async function markRead(userId: string, feedId: string, readAt: number) {
  const db = getDb(env.DB);
  const itemId = crypto.randomUUID();
  await db.insert(items).values({ id: itemId, feedId, title: "t" });
  await db.insert(itemState).values({
    itemId,
    userId,
    isRead: 1,
    readAt,
  });
}

beforeEach(resetDashboard);

describe("GET /app/api/overview/panels", () => {
  it("keeps calendar buckets and totals aligned through DST", async () => {
    const feedId = await seedFeed();
    const timestamp = Date.parse("2024-03-12T07:30:00Z");
    await markRead("dev-user-id", feedId, Date.parse("2024-03-06T08:00:00Z"));
    await markRead("dev-user-id", feedId, Date.parse("2024-03-06T07:59:59Z"));
    await markRead("dev-user-id", feedId, Date.parse("2024-03-10T08:00:00Z"));

    const body = await createActivityReader(env.DB).overviewPanels(
      "dev-user-id",
      timestamp,
      "America/Los_Angeles",
    );

    expect(body.reading.daily.map((day) => day.date)).toEqual([
      "2024-03-06",
      "2024-03-07",
      "2024-03-08",
      "2024-03-09",
      "2024-03-10",
      "2024-03-11",
      "2024-03-12",
    ]);
    expect(body.reading.total).toBe(2);
    expect(body.reading.daily.map((day) => day.count)).toEqual([
      1, 0, 0, 0, 1, 0, 0,
    ]);
    expect(body.reading.topFeeds[0]?.count).toBe(2);
  });

  it("selects the latest attempt once across large Feed lists, health and attention", async () => {
    const feedId = await seedFeed();
    await seedAttempt(feedId, {
      id: "a",
      startedAt: 1000,
      outcome: "unchanged",
    });
    await seedAttempt(feedId, {
      id: "b",
      startedAt: 1000,
      outcome: "rate_limited",
    });
    await seedAttempt(feedId, {
      id: "z",
      startedAt: 1000,
      outcome: "rate_limited",
    });

    const manyFeedIds = [
      feedId,
      ...Array.from({ length: 150 }, (_, i) => `missing-${i}`),
    ];
    const latest = await createFeedHistory(env.DB).latestAttempts(manyFeedIds);
    expect(latest.get(feedId)?.outcome).toBe("rate_limited");

    const panels = await fetchPanels();
    expect(panels.feedHealth.rateLimited).toBe(1);
    expect(panels.feedHealth.empty).toBe(0);
    expect(panels.needsAttention).toMatchObject([
      {
        feedId,
        kind: "rate_limited",
        detail: expect.stringContaining("HTTP 429"),
      },
    ]);
    const summary = await fetchApi("/app/api/overview");
    expect(await summary.json()).toMatchObject({
      attention: { total: 1, rateLimited: 1, failing: 0 },
    });
  });

  it("keeps core panels available with an invalid display timezone", async () => {
    expect((await fetchPanels("invalid-zone")).reading.daily).toHaveLength(7);
  });

  it("excludes other users' reads and unsubscribed feeds", async () => {
    const db = getDb(env.DB);
    await db.insert(users).values({ id: "other", email: "o@o", createdAt: 1 });
    const mine = await seedFeed();
    const theirs = await seedFeed({ userId: "other" });
    const orphaned = await seedFeed({ userId: null });

    const now = Date.now();
    await markRead("dev-user-id", mine, now);
    await markRead("other", theirs, now);
    await markRead("dev-user-id", orphaned, now); // not subscribed

    const body = await fetchPanels();
    expect(body.reading.total).toBe(1);
    expect(body.reading.topFeeds).toHaveLength(1);
    expect(body.reading.topFeeds[0].feedId).toBe(mine);
  });

  it("ignores stale receipts on unread Items", async () => {
    const feedId = await seedFeed();
    const db = getDb(env.DB);
    const itemId = crypto.randomUUID();
    await db.insert(items).values({ id: itemId, feedId });
    // Marked read, then unread — current state is unread: not counted.
    await db.insert(itemState).values({
      itemId,
      userId: "dev-user-id",
      isRead: 0,
      readAt: Date.now() - 1000,
    });
    const body = await fetchPanels();
    expect(body.reading.total).toBe(0);
  });

  it("buckets feed health by latest attempt outcome", async () => {
    const recovered = await seedFeed();
    await seedAttempt(recovered, { outcome: "failed", startedAt: 1000 });
    await seedAttempt(recovered, {
      outcome: "new_items",
      newItems: 3,
      startedAt: 2000,
    });
    await seedAttempt(await seedFeed(), {
      outcome: "unchanged",
      startedAt: 1000,
    });
    await seedAttempt(await seedFeed(), {
      outcome: "not_modified",
      startedAt: 1000,
    });
    await seedAttempt(await seedFeed(), {
      outcome: "rate_limited",
      startedAt: 1000,
    });
    await seedAttempt(await seedFeed(), { outcome: "failed", startedAt: 1000 });
    await seedAttempt(await seedFeed(), {
      outcome: "skipped",
      startedAt: 1000,
    });
    await seedAttempt(await seedFeed(), { outcome: null, startedAt: 1000 });
    await seedFeed(); // No attempts.
    const body = await fetchPanels();
    expect(body.feedHealth).toEqual({
      successful: 1,
      empty: 2, // ok-0 + not_modified
      rateLimited: 1,
      failed: 1,
      skipped: 1,
      running: 1,
      missing: 1,
    });
    // Older unfinished attempts do not override the latest durable Cycle status.
    expect(body.cycle.state).toBe("completed");
  });

  it("reports completed, empty, and missing cycle lifecycles", async () => {
    const db = getDb(env.DB);
    // missing: no cycle rows
    expect((await fetchPanels()).cycle.state).toBe("missing");
    await db.insert(cycleRuns).values({ id: "legacy", ranAt: 500 });
    expect((await fetchPanels()).cycle.state).toBe("unknown");

    await db.insert(cycleRuns).values({
      id: "r1",
      ranAt: 1000,
      checkedFeeds: 0,
      status: "completed",
      outcome: "empty",
    });
    expect((await fetchPanels()).cycle.state).toBe("empty");

    await db.insert(cycleRuns).values({
      id: "r2",
      ranAt: 2000,
      checkedFeeds: 4,
      status: "completed",
      outcome: "completed",
    });
    const body = await fetchPanels();
    expect(body.cycle.state).toBe("completed");
    expect(body.cycle.checkedFeeds).toBe(4);

    await db.insert(cycleRuns).values({
      id: "r3",
      ranAt: 3000,
      status: "running",
      outcome: null,
    });
    expect((await fetchPanels()).cycle.state).toBe("running");
  });

  it("lists needs-attention feeds with links and ignores plain backoff", async () => {
    const failing = await seedFeed({
      title: "Broken",
      consecutiveErrors: 3,
      lastError: "HTTP 500",
    });

    await seedFeed({ checkIntervalMinutes: 240 }); // Backoff alone is not a problem.

    const body = await fetchPanels();
    expect(body.needsAttention).toHaveLength(1);
    expect(body.needsAttention[0].feedId).toBe(failing);
    expect(body.needsAttention[0].kind).toBe("failing");
    expect(body.needsAttention[0].detail).toContain("3 consecutive errors");
  });

  it("counts manual pauses as a footnote, not attention", async () => {
    await seedFeed({
      title: "Paused",
      deactivatedAt: Date.now(),
      deactivationReason: "manual",
    });
    await seedFeed({
      title: "Auto",
      deactivatedAt: Date.now(),
      deactivationReason: "automatic_permanent",
    });

    const body = await fetchPanels();
    expect(body.needsAttention).toHaveLength(1);
    expect(body.needsAttention[0].kind).toBe("auto_deactivated");
    expect(body.manuallyPaused).toBe(1);
  });

  it("degrades the Analytics Engine panel independently", async () => {
    const body = await fetchPanels();
    expect(body.analyticsEngine.status).toBe("unavailable");
    expect(body.feedHealth.missing).toBe(0); // still computed
  });
});
