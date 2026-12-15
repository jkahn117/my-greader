import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cycleRuns,
  feedPollAttempts,
  feeds,
  items,
  subscriptions,
  users,
} from "../src/db/schema";
import {
  createFeedHealth,
  createFeedPoller,
  createPollingCycleManager,
} from "../src/feed/poll";
import type { PollEvent } from "../src/feed/poll";
import { MAX_FEED_RESPONSE_BYTES } from "../src/feed/response-body";
import { fetchApi } from "./fixtures/api";
import { runFeedPollingWorkflow } from "../src/workflows/feed_polling";
import type {
  PollingWorkflowEnv,
  WorkflowStepRunner,
} from "../src/workflows/feed_polling";
import htmlBlock from "./fixtures/feeds/html-block-page.html?raw";
import brokenXml from "./fixtures/feeds/unrecoverable.xml?raw";
import {
  db,
  feedUrl,
  NOW,
  poll,
  readFeed,
  rss,
  seedFeed,
  userId,
} from "./fixtures/feeds/poll";
import {
  feedPadding,
  streamedFeedResponse,
} from "./fixtures/feeds/response-stream";

const HOUR = 3_600_000;
const item =
  "<item><guid>one</guid><title>One</title><link>https://article.test/post</link></item>";
const oneItem = rss(item);
const notModified = () => new Response(null, { status: 304 });
const oversized = "é".repeat(8193);

function attempt(id = "first:feed") {
  return db
    .select()
    .from(feedPollAttempts)
    .where(eq(feedPollAttempts.id, id))
    .get();
}

function cycle(id: string) {
  return db.select().from(cycleRuns).where(eq(cycleRuns.id, id)).get();
}

function loggedEvents(
  calls: ReadonlyArray<ReadonlyArray<unknown>>,
  operation: string,
): Array<unknown> {
  return calls.flatMap(([line]) =>
    typeof line === "string" && line.includes(`"operation":"${operation}"`)
      ? [JSON.parse(line) as unknown]
      : [],
  );
}

/** Verify the diagnostic actually shown to a subscriber, not only the attempt row. */
async function dashboard() {
  const response = await fetchApi("/app/api/feeds");
  expect(response.status).toBe(200);
  return response.text();
}

beforeEach(seedFeed);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Feed polling policy", () => {
  it("completes an empty backload, admits late Items and excludes purged history", async () => {
    await poll(rss(""));
    expect(await attempt()).toMatchObject({
      outcome: "unchanged",
      httpStatus: 200,
      parserStatus: "success",
      newItems: 0,
    });
    expect(await readFeed()).toMatchObject({
      initialBackloadCompletedAt: NOW,
      lastSuccessfulPollAt: NOW,
      lastNewItemDiscoveredAt: null,
      nextPollAt: NOW + HOUR,
    });

    await poll(
      rss(`
      <item><guid>late</guid><title>Late</title><pubDate>Sat, 01 Jun 2024 11:00:00 GMT</pubDate></item>
      <item><guid>old</guid><title>Purged</title><pubDate>Fri, 31 May 2024 11:00:00 GMT</pubDate></item>`),
      "later",
      NOW + 2 * HOUR,
    );
    expect(await db.select().from(items)).toMatchObject([{ title: "Late" }]);
    expect(await readFeed()).toMatchObject({
      initialBackloadCompletedAt: NOW,
      lastNewItemDiscoveredAt: NOW + 2 * HOUR,
      checkIntervalMinutes: 30,
      nextPollAt: NOW + 2.5 * HOUR,
    });
  });

  it("reuses stored validators and respects a long publisher TTL across a 304", async () => {
    const etag = 'W/"known"';
    const lastModified = "Sat, 01 Jun 2024 10:00:00 GMT";
    await poll(
      new Response(rss("<ttl>360</ttl>" + item), {
        headers: { ETag: etag, "Last-Modified": lastModified },
      }),
    );
    const get = vi.fn(async () => notModified());
    await poll(get, "conditional", NOW + 6 * HOUR);
    expect(get).toHaveBeenCalledWith(
      feedUrl,
      expect.objectContaining({
        "If-None-Match": etag,
        "If-Modified-Since": lastModified,
      }),
    );
    expect(await readFeed()).toMatchObject({
      etag,
      lastModified,
      checkIntervalMinutes: 360,
      nextPollAt: NOW + 12 * HOUR,
    });
  });

  it("clears transient errors on 304 without claiming a backload or new Items", async () => {
    await db
      .update(feeds)
      .set({ consecutiveErrors: 4, lastError: "HTTP 503", etag: '"known"' });
    await poll(notModified());
    expect(await attempt()).toMatchObject({
      outcome: "not_modified",
      httpStatus: 304,
      parserStatus: "not_attempted",
      newItems: 0,
    });
    expect(await readFeed()).toMatchObject({
      consecutiveErrors: 0,
      lastError: null,
      lastSuccessfulPollAt: NOW,
      initialBackloadCompletedAt: null,
      lastNewItemDiscoveredAt: null,
      checkIntervalMinutes: 60,
      nextPollAt: NOW + HOUR,
    });
  });

  it.each([
    ["10800", 180],
    ["Sat, 01 Jun 2024 15:00:00 GMT", 180],
    ["180", 60],
    ["invalid", 60],
  ])(
    "backs off on 429 with Retry-After %s without counting a failure",
    async (retryAfter, minutes) => {
      await db
        .update(feeds)
        .set({ consecutiveErrors: 4, lastSuccessfulPollAt: NOW - HOUR });
      await poll(
        new Response(htmlBlock, {
          status: 429,
          headers: { "Retry-After": retryAfter },
        }),
      );
      expect(await attempt()).toMatchObject({
        outcome: "rate_limited",
        httpStatus: 429,
        errorClass: null,
        parserStatus: "not_attempted",
      });
      expect(await readFeed()).toMatchObject({
        consecutiveErrors: 4,
        deactivatedAt: null,
        lastSuccessfulPollAt: NOW - HOUR,
        checkIntervalMinutes: minutes,
        nextPollAt: NOW + minutes * 60_000,
        lastError: "HTTP 429 (rate limited)",
      });
    },
  );

  it("requires reactivation after two permanent errors and never copies the block page into diagnostics", async () => {
    await poll(
      new Response(htmlBlock, {
        status: 403,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    );
    const diagnostic =
      "HTTP 403 (permanent): HTML response instead of Feed content";
    expect(await attempt()).toMatchObject({
      outcome: "failed",
      errorClass: "http",
      httpStatus: 403,
      diagnostic,
    });
    const page = await dashboard();
    expect(page).toContain(diagnostic);
    expect(page).not.toContain("Verify access");
    expect(await readFeed()).toMatchObject({
      consecutiveErrors: 1,
      deactivatedAt: null,
    });

    await poll(new Response(null, { status: 404 }), "gone");
    expect(await readFeed()).toMatchObject({
      consecutiveErrors: 2,
      deactivatedAt: NOW,
      deactivationReason: "automatic_permanent",
    });
    await expect(poll(oneItem, "blocked")).resolves.toMatchObject({
      outcome: "skipped",
    });
    await createFeedHealth(env.DB, () => NOW).reactivate(userId, "feed");
    await expect(poll(oneItem, "resumed")).resolves.toMatchObject({
      outcome: "new_items",
    });
  });

  it("deactivates on the fifth transient error, not the fourth", async () => {
    await db.update(feeds).set({ consecutiveErrors: 3 });
    // Both runs selected the same Feed before the fourth failure committed.
    const [selected] = await db.select().from(feeds);
    await poll(new Response(null, { status: 503 }));
    expect(await readFeed()).toMatchObject({
      consecutiveErrors: 4,
      deactivatedAt: null,
    });
    await db.insert(cycleRuns).values({ id: "fifth", ranAt: NOW });
    const delayed = createFeedPoller(
      env.DB,
      {
        get: async () => new Response(null, { status: 503 }),
      },
      { publish() {} },
      () => NOW,
    );
    await delayed.poll(selected, {
      cycleRunId: "fifth",
      attemptId: "fifth:feed",
    });
    expect(await readFeed()).toMatchObject({
      consecutiveErrors: 5,
      deactivatedAt: NOW,
      deactivationReason: "automatic_transient",
      lastError: "HTTP 503",
    });
  });

  it("preserves Items through malformed XML and keeps their original attribution on recovery", async () => {
    await poll(oneItem);
    await poll(brokenXml, "broken", NOW + HOUR);
    expect(await attempt("broken:feed")).toMatchObject({
      outcome: "failed",
      errorClass: "parse",
      parserStatus: "failure",
      diagnostic: expect.stringMatching(/^Malformed XML:/),
    });
    expect(await dashboard()).toContain("Malformed XML");
    expect(await readFeed()).toMatchObject({
      consecutiveErrors: 1,
      lastSuccessfulPollAt: NOW,
    });
    expect(await db.select().from(items)).toMatchObject([{ title: "One" }]);

    const recovered = rss(
      item + "<item><guid>two</guid><title>Two</title></item>",
    );
    await poll(
      new Response(recovered, { headers: { "Content-Type": "text/html" } }),
      "recovery",
      NOW + 2 * HOUR,
    );
    expect(await attempt("recovery:feed")).toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });
    expect(await db.select().from(items).orderBy(items.title)).toMatchObject([
      { title: "One", firstIngestionAttemptId: "first:feed" },
      { title: "Two", firstIngestionAttemptId: "recovery:feed" },
    ]);
    expect(await readFeed()).toMatchObject({
      consecutiveErrors: 0,
      lastError: null,
    });
  });

  it.each([
    ["html root", htmlBlock.replace("<!DOCTYPE html>", "")],
    [
      "doctype only",
      `<?xml version="1.0"?><!-- challenge --><!DOCTYPE HTML><div>${oneItem}</div>`,
    ],
  ])(
    "rejects HTML with embedded RSS despite an RSS media type: %s",
    async (_, body) => {
      await poll(
        new Response(body, {
          headers: { "Content-Type": "application/rss+xml" },
        }),
      );
      expect(await attempt()).toMatchObject({
        outcome: "failed",
        httpStatus: 200,
        errorClass: "parse",
        parserStatus: "failure",
        diagnostic: "HTTP 200: HTML document instead of RSS or Atom",
      });
      expect(await db.select().from(items)).toEqual([]);
    },
  );

  it("records an aborted response stream as a terminal network failure after HTTP 200", async () => {
    await poll(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<rss>"));
          },
          pull(controller) {
            controller.error(new DOMException("body aborted", "AbortError"));
          },
        }),
      ),
    );
    expect(await attempt()).toMatchObject({
      outcome: "failed",
      errorClass: "network",
      httpStatus: 200,
      completedAt: NOW,
      parserStatus: "not_attempted",
      diagnostic: "body aborted",
    });
  });
});

describe("Ingestion limits and atomic writes", () => {
  it("trims Item content at 50 KiB without splitting a UTF-8 character", async () => {
    await poll(
      rss(
        `<item><guid>large</guid><description>${"€".repeat(18_000)}</description></item>`,
      ),
    );
    const stored = await db.select().from(items).get();
    const bytes = new TextEncoder().encode(stored?.content ?? "").length;
    expect(bytes).toBeGreaterThanOrEqual(51_198);
    expect(bytes).toBeLessThanOrEqual(51_200);
    expect(stored?.content).toContain("€".repeat(100));
    expect(stored?.content).not.toContain("\uFFFD");
  });

  it("rejects a resolved URL whose percent encoding exceeds the metadata bound", async () => {
    await poll(rss(`<item><link>/${"é".repeat(2800)}</link></item>`));
    expect(await attempt()).toMatchObject({
      outcome: "failed",
      diagnostic: "Item URL exceeds the 16384-byte metadata limit",
    });
  });

  it("rejects oversized HTTP validators before storing Items", async () => {
    await poll(
      new Response(oneItem, { headers: { ETag: `"${"a".repeat(16_384)}"` } }),
    );
    expect(await attempt()).toMatchObject({
      outcome: "failed",
      diagnostic: "Feed ETag exceeds the 16384-byte metadata limit",
    });
    expect(await db.select().from(items)).toEqual([]);
  });

  it("counts JSON escaping against the row limit but accepts a corrected 16 KiB title", async () => {
    const title = '"'.repeat(16_384);
    await poll(
      rss(
        `<item><guid>one</guid><title>${title}</title><description>${"\\".repeat(51_200)}</description></item>`,
      ),
    );
    expect(await attempt()).toMatchObject({
      outcome: "failed",
      parserStatus: "success",
      errorClass: "parse",
      diagnostic: "Item row exceeds the 131072-byte JSON limit",
    });
    expect(await readFeed()).toMatchObject({
      consecutiveErrors: 1,
      initialBackloadCompletedAt: null,
    });
    const corrected = "📰".repeat(4096);
    await poll(
      rss(`<item><guid>one</guid><title>${corrected}</title></item>`),
      "corrected",
    );
    expect(await db.select().from(items)).toMatchObject([
      { title: corrected, firstIngestionAttemptId: "corrected:feed" },
    ]);
  });

  it("rolls back a multi-chunk Feed on D1 failure and retries it as one attempt", async () => {
    await db
      .update(feeds)
      .set({ consecutiveErrors: 2, checkIntervalMinutes: 60 });
    const large = rss(
      Array.from(
        { length: 320 },
        (_, i) =>
          `<item><guid>item-${i}</guid><description>${"x".repeat(8000)}</description></item>`,
      ).join(""),
    );
    await env.DB.prepare(`CREATE TRIGGER fail_completion BEFORE UPDATE ON feeds
      WHEN NEW.last_successful_poll_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'injected completion failure'); END`).run();
    try {
      await expect(poll(large)).rejects.toThrow("injected completion failure");
    } finally {
      await env.DB.exec("DROP TRIGGER fail_completion");
    }
    expect(await db.select().from(items)).toEqual([]);
    expect(await attempt()).toMatchObject({
      outcome: null,
      newItems: 0,
      completedAt: null,
    });
    expect(await readFeed()).toMatchObject({
      lastSuccessfulPollAt: null,
      consecutiveErrors: 2,
      checkIntervalMinutes: 60,
    });

    await expect(poll(large)).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 320,
    });
    expect(
      await env.DB.prepare(`SELECT count(*) AS total, min(instr(content, ?) > 0) AS intact,
      min(first_ingestion_attempt_id) AS first, max(first_ingestion_attempt_id) AS last FROM items`)
        .bind("x".repeat(8000))
        .first(),
    ).toEqual({
      total: 320,
      intact: 1,
      first: "first:feed",
      last: "first:feed",
    });
  });
});

/** Execute the Workflow locally, retaining step boundaries for interruptions. */
function workflow(
  instanceId: string,
  triggerReason: "scheduled" | "forced" = "scheduled",
  bindings: Partial<PollingWorkflowEnv> = {},
  step: WorkflowStepRunner = { do: (_, run) => run() },
) {
  return runFeedPollingWorkflow(
    {
      DB: env.DB,
      ANALYTICS: env.ANALYTICS,
      ANALYTICS_ENABLED: "false",
      ...bindings,
    },
    {
      instanceId,
      workflowName: "feed-polling",
      timestamp: new Date(NOW),
      payload: { triggerReason },
    },
    step,
  );
}

/** Pause after the lease is acquired without relying on timers for request ordering. */
async function pendingPoll(run: string, now = NOW) {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const publish = vi.fn<(event: PollEvent) => void>();
  const result = poll(
    () => {
      started.resolve();
      return response.promise;
    },
    run,
    now,
    publish,
  );
  await started.promise;
  return { result, respond: response.resolve, publish };
}

describe("Polling leases and concurrent retries", () => {
  it("returns the winning result to overlapping runtimes and publishes it once", async () => {
    const first = await pendingPoll("same");
    const retry = await pendingPoll("same");
    first.respond(new Response(oneItem));
    const result = await first.result;
    expect(result).toMatchObject({ outcome: "new_items", newItems: 1 });
    retry.respond(notModified());
    await expect(retry.result).resolves.toEqual(result);
    expect(first.publish.mock.calls.map(([event]) => event.kind)).toEqual([
      "feedAttemptCompleted",
      "feedPolled",
    ]);
    expect(retry.publish).not.toHaveBeenCalled();
  });

  it("does not let a delayed skip overwrite ownership acquired by a retry", async () => {
    const owner = await pendingPoll("owner");
    const claimed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    // Delay the losing runtime's claim result until its retry has acquired the Feed.
    const batch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
      const result = await batch(statements);
      claimed.resolve();
      await resume.promise;
      return result;
    });
    const loser = poll(notModified(), "contender");
    await claimed.promise;
    owner.respond(new Response(rss("")));
    await owner.result;
    const retry = await pendingPoll("contender");
    resume.resolve();
    await expect(loser).rejects.toThrow("lost ownership");
    retry.respond(new Response(oneItem));
    await expect(retry.result).resolves.toMatchObject({ outcome: "new_items" });
  });

  it("fences a late storage failure when the same attempt resumes after expiry", async () => {
    const old = await pendingPoll("first");
    const retry = await pendingPoll("first", NOW + 300_001);
    old.respond(
      new Response(
        rss(`<item><guid>one</guid><title>${oversized}</title></item>`),
      ),
    );
    await expect(old.result).rejects.toThrow("lost ownership");
    expect(await attempt()).toMatchObject({ outcome: null, completedAt: null });
    expect(await readFeed()).toMatchObject({
      consecutiveErrors: 0,
      pollOwnerAttemptId: "first:feed",
    });
    retry.respond(new Response(oneItem));
    await expect(retry.result).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });
  });

  it("logs the displaced attempt and rejects late writes after another Cycle Run takes over", async () => {
    const old = await pendingPoll("old");
    vi.spyOn(Date, "now").mockReturnValue(NOW + 300_001);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => notModified()),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await workflow("replacement");
    expect(loggedEvents(log.mock.calls, "pollFeed")).toContainEqual(
      expect.objectContaining({
        cycleRunId: "old",
        attemptId: "old:feed",
        outcome: "skipped",
        httpStatus: null,
      }),
    );
    expect(
      await createPollingCycleManager(env.DB, Date.now).complete("old", 1, 1),
    ).toMatchObject({
      checkedFeeds: 0,
      skippedFeeds: 1,
    });
    const current = await readFeed();
    old.respond(new Response(oneItem));
    await expect(old.result).resolves.toMatchObject({ outcome: "skipped" });
    expect(old.publish).not.toHaveBeenCalled();
    expect(await readFeed()).toEqual(current);
    expect(await db.select().from(items)).toEqual([]);
  });

  it("counts a forced run as skipped while a scheduled run owns the Feed", async () => {
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        started.resolve();
        return response.promise;
      }),
    );
    const owner = workflow("owner");
    await started.promise;
    try {
      await workflow("contender", "forced");
      expect(await cycle("contender")).toMatchObject({
        status: "completed",
        selectedFeeds: 1,
        checkedFeeds: 0,
        skippedFeeds: 1,
      });
    } finally {
      response.resolve(notModified());
      await owner;
    }
    expect(fetch).toHaveBeenCalledOnce();
    expect(await cycle("owner")).toMatchObject({
      checkedFeeds: 1,
      skippedFeeds: 0,
    });
  });
});

/** Additional subscriptions exercise selection and multi-batch polling in due-time order. */
async function addFeeds(count: number) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: "extra-" + i,
    feedUrl: "https://extra.test/" + i,
    nextPollAt: i + 1,
  }));
  await db.insert(feeds).values(rows);
  await db
    .insert(subscriptions)
    .values(rows.map(({ id }) => ({ id, userId, feedId: id })));
  return rows;
}

describe("Polling Workflow", () => {
  it("selects a shared Feed once and bypasses only due time on a forced run", async () => {
    await db
      .insert(users)
      .values({ id: "other", email: "other@example.test", createdAt: NOW });
    await db
      .insert(subscriptions)
      .values({ id: "other", userId: "other", feedId: "feed" });
    const [future, inactive] = await addFeeds(2);
    await db
      .update(feeds)
      .set({ nextPollAt: Date.now() + HOUR })
      .where(eq(feeds.id, future.id));
    await db
      .update(feeds)
      .set({ deactivatedAt: NOW })
      .where(eq(feeds.id, inactive.id));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => notModified()),
    );
    await workflow("regular");
    await workflow("forced", "forced");
    expect(await cycle("regular")).toMatchObject({
      activeFeeds: 2,
      selectedFeeds: 1,
      checkedFeeds: 1,
    });
    expect(await cycle("forced")).toMatchObject({
      activeFeeds: 2,
      selectedFeeds: 2,
      checkedFeeds: 2,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).not.toHaveBeenCalledWith(inactive.feedUrl, expect.anything());
  });

  it("skips a Feed deactivated after selection without sending an HTTP request", async () => {
    vi.stubGlobal("fetch", vi.fn());
    await workflow(
      "selected",
      "scheduled",
      {},
      {
        async do(name, run) {
          if (name === "fetch-batch-0") {
            await createFeedHealth(env.DB, Date.now).deactivate(userId, "feed");
          }
          return run();
        },
      },
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(await cycle("selected")).toMatchObject({
      status: "completed",
      selectedFeeds: 1,
      checkedFeeds: 0,
      failedFeeds: 0,
      skippedFeeds: 1,
    });
  });

  it("recovers a failed summary send on the next empty run without repeating HTTP", async () => {
    await env.DB.exec("UPDATE summary_settings SET enabled = 1");
    await env.DB.exec(
      "INSERT INTO summary_rules (hostname, enabled, created_at, updated_at) VALUES ('article.test', 1, 0, 0)",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(oneItem)),
    );
    const sendBatch = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const bindings = { SUMMARY_QUEUE: { sendBatch } };
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await workflow("first", "scheduled", bindings);
    expect(await cycle("first")).toMatchObject({
      status: "completed",
      newItems: 1,
      failedFeeds: 0,
    });
    const pending = await env.DB.prepare(
      "SELECT item_id, status FROM item_summaries",
    ).first();
    expect(pending).toMatchObject({ status: "pending" });

    await workflow("empty", "scheduled", bindings);
    expect(await cycle("empty")).toMatchObject({
      status: "completed",
      outcome: "empty",
      selectedFeeds: 0,
      checkedFeeds: 0,
    });
    expect(await db.select().from(feedPollAttempts)).toHaveLength(1);
    expect(fetch).toHaveBeenCalledOnce();
    expect(sendBatch).toHaveBeenCalledTimes(2);
    expect(sendBatch).toHaveBeenLastCalledWith([{ body: pending?.item_id }]);
    expect(loggedEvents(warn.mock.calls, "pollCycle")).toEqual([
      expect.objectContaining({
        cycleRunId: "first",
        selectedFeeds: 1,
        dispatch: { sentIds: 0, error: "offline" },
      }),
    ]);
    expect(loggedEvents(info.mock.calls, "pollCycle")).toEqual([
      expect.objectContaining({
        cycleRunId: "empty",
        dispatch: { sentIds: 1 },
        totalActiveFeeds: 1,
        selectedFeeds: 0,
        checkedFeeds: 0,
        newArticles: 0,
        failedFeeds: 0,
        skippedFeeds: 0,
        triggerReason: "scheduled",
      }),
    ]);
  });

  it("rejects oversized responses and metadata without losing the next batch", async () => {
    const extras = await addFeeds(8);
    const metadata = extras[0];
    await db
      .update(feeds)
      .set({ consecutiveErrors: 4, etag: '"old"' })
      .where(eq(feeds.id, metadata.id));
    const stream = streamedFeedResponse([
      ...feedPadding(MAX_FEED_RESPONSE_BYTES),
      Uint8Array.of(32),
    ]);
    const xml = rss(
      item + `<item><guid>two</guid><title>${oversized}</title></item>`,
    ).replace("</rss>", "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === feedUrl) {
          return stream.response;
        }
        if (url === metadata.feedUrl) {
          return new Response(xml, { headers: { ETag: '"new"' } });
        }
        if (url === extras[7].feedUrl) {
          return new Response(oneItem);
        }
        return notModified();
      }),
    );
    await workflow("batch");
    expect(await attempt("batch:feed")).toMatchObject({
      outcome: "failed",
      errorClass: "network",
      httpStatus: 200,
      parserStatus: "not_attempted",
      diagnostic: "Feed response exceeds the 3145728-byte limit",
    });
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(await attempt("batch:" + metadata.id)).toMatchObject({
      outcome: "failed",
      errorClass: "parse",
      parserStatus: "fallback",
      newItems: 0,
      diagnostic: "Item title exceeds the 16384-byte metadata limit",
    });
    expect(
      await db.select().from(feeds).where(eq(feeds.id, metadata.id)).get(),
    ).toMatchObject({
      etag: '"old"',
      deactivationReason: "automatic_transient",
      initialBackloadCompletedAt: null,
    });
    expect(await db.select().from(items)).toMatchObject([
      { feedId: extras[7].id },
    ]);
    expect(await cycle("batch")).toMatchObject({
      status: "completed",
      checkedFeeds: 9,
      failedFeeds: 2,
      newItems: 1,
    });
  });

  it("replays an unacknowledged batch without duplicate HTTP, Items or logs even when logging fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(oneItem)),
    );
    const info = vi
      .spyOn(console, "log")
      .mockImplementation((line: unknown) => {
        if (
          typeof line === "string" &&
          line.includes('"operation":"pollFeed"')
        ) {
          throw new Error("logger unavailable");
        }
      });
    const completedSteps = new Map<string, Promise<object | void>>();
    let loseBatchAcknowledgment = true;
    const step: WorkflowStepRunner = {
      async do<T extends object | void>(
        name: string,
        run: () => Promise<T>,
      ): Promise<T> {
        const completed = completedSteps.get(name);
        if (completed) {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A named step keeps its result type on replay.
          return completed as Promise<T>;
        }
        const result = await run();
        if (name === "fetch-batch-0" && loseBatchAcknowledgment) {
          loseBatchAcknowledgment = false;
          throw new Error("lost acknowledgment");
        }
        completedSteps.set(name, Promise.resolve(result));
        return result;
      },
    };
    await expect(workflow("retry", "forced", {}, step)).rejects.toThrow(
      "lost acknowledgment",
    );
    expect(await cycle("retry")).toMatchObject({
      status: "running",
      completedAt: null,
      outcome: null,
    });
    await workflow("retry", "forced", {}, step);
    await workflow("retry", "forced", {}, step);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await cycle("retry")).toMatchObject({
      status: "completed",
      checkedFeeds: 1,
      newItems: 1,
    });
    expect(await db.select().from(items)).toMatchObject([
      { firstIngestionAttemptId: "retry:feed" },
    ]);
    expect(loggedEvents(info.mock.calls, "pollFeed")).toEqual([
      expect.objectContaining({
        eventName: "feed_attempt_completed",
        cycleRunId: "retry",
        attemptId: "retry:feed",
        feedId: "feed",
        outcome: "new_items",
        httpStatus: 200,
        parserStatus: "success",
        newItems: 1,
        errorClass: null,
      }),
    ]);
    expect(loggedEvents(info.mock.calls, "pollCycle")).toEqual([
      expect.objectContaining({
        cycleRunId: "retry",
        totalActiveFeeds: 1,
        selectedFeeds: 1,
        checkedFeeds: 1,
        newArticles: 1,
        failedFeeds: 0,
        skippedFeeds: 0,
        triggerReason: "forced",
      }),
    ]);
  });

  it("keeps committed evidence when another Feed in the batch rejects", async () => {
    const [other] = await addFeeds(1);
    await db.insert(cycleRuns).values({ id: "other", ranAt: NOW });
    await db.insert(feedPollAttempts).values({
      id: "mixed:" + other.id,
      cycleRunId: "other",
      feedId: other.id,
      startedAt: NOW,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => notModified()),
    );
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(workflow("mixed")).rejects.toThrow("conflicting identity");
    expect(await cycle("mixed")).toMatchObject({
      status: "running",
      completedAt: null,
    });
    expect(loggedEvents(info.mock.calls, "pollFeed")).toEqual([
      expect.objectContaining({
        attemptId: "mixed:feed",
        outcome: "not_modified",
        httpStatus: 304,
      }),
    ]);
    expect(loggedEvents(info.mock.calls, "pollCycle")).toEqual([]);
    expect(loggedEvents(error.mock.calls, "pollCycle")).toEqual([
      expect.objectContaining({
        cycleRunId: "mixed",
        triggerReason: "scheduled",
        stepName: "fetch-batch-0",
        error: expect.objectContaining({
          message: expect.stringContaining("conflicting identity"),
        }),
      }),
    ]);
  });

  it("keeps failure history and severity when Analytics Engine is unavailable", async () => {
    const [other] = await addFeeds(1);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (url: string) =>
          new Response(null, { status: url === feedUrl ? 503 : 429 }),
      ),
    );
    const writeDataPoint = vi.fn(() => {
      throw new Error("offline");
    });
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await workflow("outage", "scheduled", {
      ANALYTICS_ENABLED: "true",
      ANALYTICS: { writeDataPoint },
    });
    expect(writeDataPoint).toHaveBeenCalled();
    expect(await cycle("outage")).toMatchObject({
      status: "completed",
      checkedFeeds: 2,
      failedFeeds: 1,
    });
    expect(await attempt("outage:feed")).toMatchObject({
      outcome: "failed",
      errorClass: "http",
      httpStatus: 503,
    });
    expect(loggedEvents(error.mock.calls, "pollFeed")).toEqual([
      expect.objectContaining({
        cycleRunId: "outage",
        attemptId: "outage:feed",
        feedId: "feed",
        outcome: "failed",
        errorClass: "http",
        httpStatus: 503,
        newItems: 0,
        diagnostic: "HTTP 503",
        error: expect.objectContaining({
          message: "HTTP 503",
          why: expect.any(String),
          fix: expect.any(String),
        }),
      }),
    ]);
    expect(loggedEvents(warn.mock.calls, "pollFeed")).toEqual([
      expect.objectContaining({
        cycleRunId: "outage",
        attemptId: "outage:" + other.id,
        outcome: "rate_limited",
        httpStatus: 429,
        errorClass: null,
      }),
    ]);
    expect(loggedEvents(info.mock.calls, "pollCycle")).toEqual([
      expect.objectContaining({
        cycleRunId: "outage",
        checkedFeeds: 2,
        failedFeeds: 1,
      }),
    ]);
  });

  it("bounds and redacts network diagnostics in D1, terminal logs and the dashboard", async () => {
    const url =
      "https://private-user:private-password@host.test/rss?token=private-query#private-fragment";
    await db.update(feeds).set({ feedUrl: url, title: "private-title" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(
          `Cannot fetch ${url} Bearer private-bearer GoogleLogin auth=private-google token=private-token ${"detail ".repeat(200)}`,
        );
      }),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await workflow("redacted");
    const saved = await attempt("redacted:feed");
    expect(saved).toMatchObject({
      outcome: "failed",
      errorClass: "network",
      httpStatus: null,
    });
    expect(saved?.diagnostic).toHaveLength(500);
    expect(saved?.diagnostic).toContain("[redacted]");
    const terminal = log.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("feed_attempt_completed"));
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toContain(JSON.stringify(saved?.diagnostic));
    expect(terminal[0]).not.toMatch(/private-|dev-user-id|userId|feedTitle/);
    expect(await dashboard()).not.toMatch(
      /private-bearer|private-google|private-token/,
    );
  });
});
