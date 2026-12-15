import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { items, users } from "../src/db/schema";
import { getDb } from "../src/lib/db";
import type { FeedAttemptsResponse } from "../src/shared/dashboard-api";
import {
  fetchApi,
  resetDashboard,
  seedAttempt,
  seedFeed,
} from "./fixtures/api";

beforeEach(resetDashboard);

/** Follow the route's opaque cursor without using the server's decoder. */
async function page(feedId: string, query = "") {
  const response = await fetchApi(`/app/api/feeds/${feedId}/attempts${query}`);
  expect(response.status).toBe(200);
  return response.json<FeedAttemptsResponse>();
}

describe("GET /app/api/feeds/:feedId/attempts", () => {
  it("returns attempts newest-first with diagnostics and items", async () => {
    const feedId = await seedFeed({ lastSuccessfulPollAt: 2000 });

    const a1 = await seedAttempt(feedId, {
      startedAt: 1000,
      outcome: "new_items",
      newItems: 1,
    });

    const a2 = await seedAttempt(feedId, {
      startedAt: 2000,
      outcome: "failed",
      httpStatus: 500,
      errorClass: "http",
      diagnostic: "HTTP 500",
      parserStatus: "not_attempted",
    });

    const db = getDb(env.DB);
    await db.insert(items).values({
      id: "item-1",
      feedId,
      title: "Hello",
      url: "https://x.example/1",
      firstIngestionAttemptId: a1,
    });

    const body = await page(feedId);

    expect(body.attempts.map((a) => a.id)).toEqual([a2, a1]);
    expect(body.attempts[0].status).toBe("error");
    expect(body.attempts[0].errorKind).toBe("http");
    expect(body.attempts[0].errorMessage).toBe("HTTP 500");
    expect(body.attempts[0].parserState).toBe("not_attempted");
    expect(body.attempts[1].items).toEqual([
      { id: "item-1", title: "Hello", url: "https://x.example/1" },
    ]);
    expect(body.historyState).toBe("ok");
    expect(body.retentionDays).toBe(30);
    expect(body.nextCursor).toBeNull();
  });

  it("rejects attempts reads for feeds the user doesn't own", async () => {
    const db = getDb(env.DB);
    await db
      .insert(users)
      .values({ id: "someone-else", email: "x@x", createdAt: 1 });
    const otherFeed = await seedFeed({ userId: "someone-else" });
    const res = await fetchApi(`/app/api/feeds/${otherFeed}/attempts`);
    expect(res.status).toBe(404);
  });

  it("paginates across both tied and older timestamps", async () => {
    const feedId = await seedFeed();
    await seedAttempt(feedId, { id: "a-1", startedAt: 1000 });
    await seedAttempt(feedId, { id: "a-3", startedAt: 1000 });
    await seedAttempt(feedId, { id: "a-2", startedAt: 1000 });
    await seedAttempt(feedId, { id: "older", startedAt: 900 });

    const first = await page(feedId, "?limit=2");
    expect(first.attempts.map((a) => a.id)).toEqual(["a-3", "a-2"]);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await page(
      feedId,
      `?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`,
    );
    expect(second.attempts.map((a) => a.id)).toEqual(["a-1", "older"]);
    expect(second.nextCursor).toBeNull();
  });

  it.each(["1.5", "0", "abc"])("rejects limit=%s", async (limit) => {
    const feedId = await seedFeed();
    const response = await fetchApi(
      `/app/api/feeds/${feedId}/attempts?limit=${limit}`,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "limit must be a positive integer",
    });
  });

  it("rejects an invalid cursor", async () => {
    const feedId = await seedFeed();

    const res = await fetchApi(
      `/app/api/feeds/${feedId}/attempts?cursor=not-a-cursor`,
    );

    expect(res.status).toBe(400);
  });

  it("derives problem and rate-limit streaks from terminal checks", async () => {
    const feedId = await seedFeed();
    const t = 1_000_000;
    await seedAttempt(feedId, { startedAt: t, outcome: "failed" });
    await seedAttempt(feedId, { startedAt: t - 2, outcome: "failed" });
    await seedAttempt(feedId, { startedAt: t - 1, outcome: "skipped" });
    await seedAttempt(feedId, { startedAt: t - 3, outcome: "unchanged" });
    await seedAttempt(feedId, {
      startedAt: t + 1,
      outcome: null,
    });

    const body = await page(feedId);
    expect(body.streaks.problem.count).toBe(2);
    expect(body.streaks.problem.lowerBound).toBe(false);
    expect(body.streaks.rateLimited.count).toBe(0);
    // In-progress attempt is listed, not counted.
    expect(body.attempts.some((a) => a.status === "in_progress")).toBe(true);
  });

  it("successive 429s form a rate-limit streak", async () => {
    const feedId = await seedFeed();
    const t = 1_000_000;
    await seedAttempt(feedId, {
      startedAt: t,
      outcome: "rate_limited",
      httpStatus: 429,
    });
    await seedAttempt(feedId, {
      startedAt: t - 1,
      outcome: "rate_limited",
      httpStatus: 429,
    });

    const body = await page(feedId);
    expect(body.streaks.rateLimited.count).toBe(2);
    expect(body.streaks.problem.count).toBe(0);
  });

  it("groups problems by evidence class and HTTP status over the labeled window", async () => {
    const feedId = await seedFeed();
    const now = Date.now();
    await seedAttempt(feedId, {
      startedAt: now - 1000,
      outcome: "failed",
      httpStatus: 500,
      errorClass: "http",
      diagnostic: "HTTP 500",
    });
    await seedAttempt(feedId, {
      startedAt: now - 1500,
      outcome: "failed",
      httpStatus: 500,
      errorClass: "http",
      diagnostic: "HTTP 500 older",
    });
    await seedAttempt(feedId, {
      startedAt: now - 2000,
      outcome: "failed",
      httpStatus: 503,
      errorClass: "http",
      diagnostic: "HTTP 503",
    });
    await seedAttempt(feedId, {
      startedAt: now - 2500,
      outcome: "rate_limited",
      httpStatus: 429,
      diagnostic: "HTTP 429 (rate limited)",
    });
    await seedAttempt(feedId, {
      startedAt: now - 3000,
      outcome: "failed",
      httpStatus: null,
      errorClass: "network",
      diagnostic: "socket hangup",
    });
    // Successful checks are never problems.
    await seedAttempt(feedId, { startedAt: now - 3500, outcome: "unchanged" });
    // Outside the 30-day window — excluded.
    await seedAttempt(feedId, {
      startedAt: now - 40 * 24 * 60 * 60 * 1000,
      outcome: "failed",
      errorClass: "parse",
      diagnostic: "old",
    });

    const body = await page(feedId);
    expect(body.problemGroups.windowDays).toBe(30);

    const byKey = Object.fromEntries(
      body.problemGroups.groups.map((g) => [`${g.kind}:${g.httpStatus}`, g]),
    );

    expect(body.problemGroups.groups[0]).toMatchObject({
      kind: "http",
      httpStatus: 500,
      count: 2,
      lastMessage: "HTTP 500",
    });
    expect(byKey["http:503"].count).toBe(1);
    expect(byKey["rate_limited:429"].count).toBe(1);
    expect(byKey["network:null"].count).toBe(1);
    expect(body.problemGroups.groups.some((g) => g.kind === "parse")).toBe(
      false,
    );
    expect(body.problemGroups.groups).toHaveLength(4);
  });

  it("distinguishes legacy and empty history from zero activity", async () => {
    const legacyFeed = await seedFeed({ lastSuccessfulPollAt: 12_345 });
    expect((await page(legacyFeed)).historyState).toBe("legacy");

    const neverChecked = await seedFeed();
    const body = await page(neverChecked);
    expect(body.historyState).toBe("empty");
    expect(body.attempts).toEqual([]);
  });
});
