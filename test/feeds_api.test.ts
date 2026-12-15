import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFeedPollingWorkflow } from "../src/workflows/feed_polling";
import { getDb } from "../src/lib/db";
import {
  feeds,
  items,
  itemState,
  subscriptions,
  users,
} from "../src/db/schema";
import type { FeedsResponse } from "../src/shared/dashboard-api";
import {
  fetchApi,
  resetDashboard,
  seedAttempt,
  seedFeed,
  seedToken,
} from "./fixtures/api";

beforeEach(resetDashboard);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("GET /app/api/feeds", () => {
  it("returns only the authenticated user's subscriptions", async () => {
    const mine = await seedFeed({ folder: "Tech" });
    await getDb(env.DB)
      .insert(users)
      .values({ id: "other-user", email: "other@localhost", createdAt: 1 });
    await seedFeed({ userId: "other-user", folder: "Private" });

    const res = await fetchApi("/app/api/feeds");
    expect(res.status).toBe(200);
    const body = await res.json<FeedsResponse>();
    expect(body.feeds.map((f) => f.feedId)).toEqual([mine]);
    expect(body.folders).toEqual(["Tech"]);
  });

  it("distinguishes latest outcomes from last success and legacy Deactivation", async () => {
    await seedFeed({
      title: "OK",
      lastSuccessfulPollAt: 1000,
      nextPollAt: 3000,
    });
    const limited = await seedFeed({ title: "Limited" });
    await seedAttempt(limited, { startedAt: 2000, outcome: "rate_limited" });
    const failed = await seedFeed({
      title: "Broken",
      lastSuccessfulPollAt: 1000,
    });
    await seedAttempt(failed, { startedAt: 2000, outcome: "failed" });
    await seedFeed({
      title: "Dead",
      deactivatedAt: 1000,
      pollStateOrigin: "legacy_uncertain",
      deactivationReason: "legacy_unknown",
    });
    await seedFeed({ title: "Fresh" });

    const res = await fetchApi("/app/api/feeds");
    const body = await res.json<FeedsResponse>();
    const byTitle = new Map(body.feeds.map((f) => [f.title, f]));
    expect(byTitle.get("OK")).toMatchObject({
      status: "active",
      lastSuccessfulAt: 1000,
      nextCheckAt: 3000,
    });
    expect(byTitle.get("Limited")?.status).toBe("rate_limited");
    expect(byTitle.get("Broken")).toMatchObject({
      status: "failing",
      lastSuccessfulAt: 1000,
      lastCheckedAt: 2000,
    });
    expect(byTitle.get("Dead")).toMatchObject({
      status: "deactivated",
      legacyUncertain: true,
      deactivatedReason: "legacy_unknown",
    });
    expect(byTitle.get("Fresh")?.status).toBe("new");
  });
});

describe("POST /app/api/import", () => {
  const opml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <body>
    <outline text="Tech">
      <outline type="rss" text="Tech Blog" xmlUrl="https://tech.example.com/feed.xml"/>
    </outline>
    <outline type="rss" text="Unfiled" xmlUrl="https://unfiled.example.com/feed.xml"/>
  </body>
</opml>`;

  it("imports feeds and counts duplicates separately", async () => {
    const existing = await seedFeed({
      feedUrl: "https://tech.example.com/feed.xml",
      folder: "Keep",
    });

    const form = new FormData();
    form.set("opml", new File([opml], "feeds.opml", { type: "text/xml" }));

    const res = await fetchApi("/app/api/import", {
      method: "POST",
      body: form,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      imported: 1,
      duplicates: 1,
      errors: [],
    });
    const subs = await getDb(env.DB).select().from(subscriptions);
    expect(subs).toHaveLength(2);
    expect(subs.find((s) => s.feedId === existing)?.folder).toBe("Keep");
    expect(subs.find((s) => s.feedId !== existing)?.folder).toBeNull();
  });

  it("rejects a missing file with a safe error", async () => {
    const res = await fetchApi("/app/api/import", {
      method: "POST",
      body: new FormData(),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.any(String) });
  });
});

describe("feed detail + deactivation", () => {
  it("rejects reads and mutations for feeds the user doesn't own", async () => {
    await getDb(env.DB)
      .insert(users)
      .values({ id: "other-user", email: "other@localhost", createdAt: 1 });
    const theirs = await seedFeed({ userId: "other-user" });

    const requests = [
      { method: "GET", path: `/app/api/feeds/${theirs}` },
      { method: "POST", path: `/app/api/feeds/${theirs}/deactivate` },
      { method: "DELETE", path: `/app/api/feeds/${theirs}` },
    ];

    for (const request of requests) {
      const res = await fetchApi(request.path, { method: request.method });

      expect(res.status, request.method).toBe(404);
    }

    expect(await getDb(env.DB).select().from(subscriptions).all()).toHaveLength(
      1,
    );
  });

  it("removes an owned Subscription from the dashboard and reader API", async () => {
    const feedId = await seedFeed();
    const rawToken = "dashboard-remove-token";
    const db = getDb(env.DB);
    await db
      .insert(users)
      .values({ id: "other-user", email: "other@localhost", createdAt: 1 });
    await db.insert(subscriptions).values({
      id: "other-subscription",
      userId: "other-user",
      feedId,
    });
    await db.insert(items).values({
      id: "retained-item",
      feedId,
      title: "Retained Item",
    });
    await db.insert(itemState).values({
      itemId: "retained-item",
      userId: "dev-user-id",
      isStarred: 1,
    });

    await seedToken(rawToken);
    const removed = await fetchApi(`/app/api/feeds/${feedId}`, {
      method: "DELETE",
    });

    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ removed: true });

    const readerList = await fetchApi("/reader/api/0/subscription/list", {
      headers: { Authorization: `GoogleLogin auth=${rawToken}` },
    });

    expect(readerList.status).toBe(200);
    expect(await readerList.json()).toEqual({ subscriptions: [] });

    const dashboardList = await fetchApi("/app/api/feeds");

    expect(await dashboardList.json()).toMatchObject({ feeds: [] });
    expect((await fetchApi(`/app/api/feeds/${feedId}`)).status).toBe(404);
    expect(await db.select().from(subscriptions).all()).toMatchObject([
      { userId: "other-user", feedId },
    ]);
    expect(await db.select().from(feeds).all()).toMatchObject([{ id: feedId }]);
    expect(await db.select().from(items).all()).toMatchObject([
      { id: "retained-item", feedId },
    ]);
    expect(await db.select().from(itemState).all()).toMatchObject([
      { itemId: "retained-item", userId: "dev-user-id", isStarred: 1 },
    ]);
  });

  it("carries the latest check through detail, Deactivation and recovery", async () => {
    const feedId = await seedFeed({
      lastSuccessfulPollAt: 1000,
      initialBackloadCompletedAt: 1000,
      consecutiveErrors: 2,
    });
    await seedAttempt(feedId, { startedAt: 2000, outcome: "rate_limited" });
    const path = `/app/api/feeds/${feedId}`;

    const detail = await fetchApi(path);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      feedId,
      status: "rate_limited",
      lastCheckedAt: 2000,
      lastSuccessfulAt: 1000,
      backloadComplete: true,
    });

    const off = await fetchApi(`${path}/deactivate`, { method: "POST" });
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({
      status: "deactivated",
      deactivatedReason: "manual",
      lastCheckedAt: 2000,
    });

    const on = await fetchApi(`${path}/reactivate`, { method: "POST" });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({
      deactivatedAt: null,
      deactivatedReason: null,
      consecutiveErrors: 0,
    });
  });

  it.each([
    { action: "deactivate", loggingFails: false },
    { action: "reactivate", loggingFails: false },
    { action: "deactivate", loggingFails: true },
  ])(
    "emits one cancellation event for $action despite repeated requests and late polling completion, loggingFails=$loggingFails",
    async ({ action, loggingFails }) => {
      const feedId = await seedFeed();
      const pendingResponse = Promise.withResolvers<Response>();

      const network = vi.fn(() => pendingResponse.promise);
      vi.stubGlobal("fetch", network);

      const logs = vi.spyOn(console, "log").mockImplementation((output) => {
        if (
          loggingFails &&
          String(output).includes(`"attemptId":"cancel-cycle:${feedId}"`)
        ) {
          throw new Error("Log delivery unavailable");
        }
      });

      const polling = runFeedPollingWorkflow(
        { DB: env.DB, ANALYTICS: env.ANALYTICS, ANALYTICS_ENABLED: "false" },
        {
          instanceId: "cancel-cycle",
          workflowName: "feed-polling",
          timestamp: new Date(),
          payload: { triggerReason: "scheduled" },
        },
        { do: (_name, callback) => callback() },
      );

      await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());

      try {
        const changed = await fetchApi(`/app/api/feeds/${feedId}/${action}`, {
          method: "POST",
        });

        expect(changed.status).toBe(200);

        const repeated = await fetchApi(`/app/api/feeds/${feedId}/${action}`, {
          method: "POST",
        });

        expect(repeated.status).toBe(200);
      } finally {
        pendingResponse.resolve(new Response(null, { status: 304 }));
        await polling;
      }

      const terminalEvents = logs.mock.calls
        .map(([output]) => String(output))
        .filter(
          (output) =>
            output.includes('"eventName":"feed_attempt_completed"') &&
            output.includes(`"attemptId":"cancel-cycle:${feedId}"`),
        );

      expect(terminalEvents).toHaveLength(1);
      const output = terminalEvents[0] ?? "";
      expect(output).toContain('"level":"info"');
      expect(output).toContain('"cycleRunId":"cancel-cycle"');
      expect(output).toContain(`"attemptId":"cancel-cycle:${feedId}"`);
      expect(output).toContain(`"feedId":"${feedId}"`);
      expect(output).toContain('"outcome":"skipped"');
      expect(output).toContain('"errorClass":null');
      expect(output).toContain('"httpStatus":null');
      expect(output).toContain('"parserStatus":"not_attempted"');
      expect(output).toContain('"newItems":0');
      expect(output).not.toContain("dev-user-id");
      expect(output).not.toContain("userId");
      expect(network).toHaveBeenCalledOnce();
      expect(
        await env.DB.prepare(
          "SELECT outcome FROM feed_poll_attempts WHERE id = ?",
        )
          .bind(`cancel-cycle:${feedId}`)
          .first(),
      ).toEqual({ outcome: "skipped" });
      expect(
        await env.DB.prepare(
          "SELECT status, skipped_feeds FROM cycle_runs WHERE id = ?",
        )
          .bind("cancel-cycle")
          .first(),
      ).toEqual({ status: "completed", skipped_feeds: 1 });
    },
  );
});

describe("POST /app/api/feeds/sync", () => {
  it("normal sync respects due-time eligibility", async () => {
    await seedFeed({ nextPollAt: Date.now() + 60_000 });
    const res = await fetchApi("/app/api/feeds/sync", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      triggered: true,
      forced: false,
      eligible: 0,
    });
  });

  it("forced sync bypasses due time but still excludes deactivated feeds", async () => {
    await seedFeed({ nextPollAt: Date.now() + 60_000 });
    await seedFeed({ deactivatedAt: Date.now(), deactivationReason: "manual" });
    await seedFeed({ userId: null });
    const res = await fetchApi("/app/api/feeds/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force: true }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      triggered: true,
      forced: true,
      eligible: 1,
    });
  });

  it("rejects a malformed body", async () => {
    const res = await fetchApi("/app/api/feeds/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });

    expect(res.status).toBe(400);
  });
});
