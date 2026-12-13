import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../src/lib/db";
import { logger } from "../src/lib/logger";
import { deriveItemId } from "../src/lib/crypto";
import { parseFeed } from "../src/lib/feed-parser";
import { cycleRuns, feeds, subscriptions, users } from "../src/db/schema";
import { createFeedPoller, createPollingCycleManager } from "../src/feed/poll";
import type { FeedToCheck, FeedTransport } from "../src/feed/poll";
import { MAX_FEED_RESPONSE_BYTES } from "../src/feed/response-body";
import { runFeedPollingWorkflow } from "../src/workflows/feed_polling";
import type {
  PollingWorkflowEnv,
  WorkflowStepRunner,
} from "../src/workflows/feed_polling";
import {
  feedPadding,
  streamedFeedResponse,
} from "./fixtures/feeds/response-stream";

const EMPTY_RSS = `<?xml version="1.0"?><rss version="2.0"><channel>
  <title>Empty Feed</title><link>https://example.com</link>
</channel></rss>`;

const ONE_ITEM_RSS = `<?xml version="1.0"?><rss version="2.0"><channel>
  <title>One Item Feed</title><link>https://example.com</link><item>
    <title>One Item</title><link>https://example.com/one</link>
    <guid>https://example.com/one</guid>
  </item>
</channel></rss>`;

function rssWithItemTitle(title: string): string {
  return ONE_ITEM_RSS.replace(
    "<title>One Item</title>",
    `<title>${title}</title>`,
  );
}

/** Builds a large but ordinary RSS document without coupling the test to parser internals. */
function rssWithItems(count: number): string {
  const itemXml = Array.from(
    { length: count },
    (_, index) => `<item>
      <title>Item ${index}</title>
      <link>https://example.com/items/${index}</link>
      <guid>large-item-${index}</guid>
      <description>${"content ".repeat(900)}</description>
    </item>`,
  ).join("");

  return `<?xml version="1.0"?><rss version="2.0"><channel>
    <title>Large Feed</title><link>https://example.com</link>${itemXml}
  </channel></rss>`;
}

/** Runs Workflow steps immediately while preserving their named execution boundary. */
function immediateStep(): WorkflowStepRunner {
  return {
    do<T extends object | void>(
      _name: string,
      callback: () => Promise<T>,
    ): Promise<T> {
      return callback();
    },
  };
}

/** Runs a hook before each immediate Workflow step callback. */
function stepWithBefore(
  before: (name: string) => Promise<void>,
): WorkflowStepRunner {
  return {
    async do<T extends object | void>(
      name: string,
      callback: () => Promise<T>,
    ): Promise<T> {
      await before(name);

      return callback();
    },
  };
}

/** Creates the workflow binding set with test-specific configuration. */
function workflowEnv(
  overrides: Partial<PollingWorkflowEnv> = {},
): PollingWorkflowEnv {
  return {
    DB: env.DB,
    ANALYTICS: env.ANALYTICS,
    ANALYTICS_ENABLED: "false",
    ...overrides,
  };
}

/** Simulates a deliberately small D1 string limit on Item JSON parameters only. */
function limitItemJsonParameter(maxBytes: number): D1Database {
  const encoder = new TextEncoder();

  return new Proxy(env.DB, {
    get(db, key: keyof D1Database) {
      if (key !== "prepare") {
        return db[key].bind(db);
      }

      return (query: string) => {
        const statement = db.prepare(query);

        if (!query.includes("FROM json_each(?)")) {
          return statement;
        }

        return new Proxy(statement, {
          get(target, key: keyof D1PreparedStatement) {
            if (key !== "bind") {
              return target[key].bind(target);
            }

            return (...values: Array<unknown>) => {
              if (
                values.some(
                  (value) =>
                    typeof value === "string" &&
                    encoder.encode(value).length > maxBytes,
                )
              ) {
                throw new Error("mock D1 Item JSON parameter limit exceeded");
              }

              return target.bind(...values);
            };
          },
        });
      };
    },
  });
}

/** Creates the public FeedPoller input from a seeded Feed row. */
function feedInput(
  id: string,
  overrides: Partial<FeedToCheck> = {},
): FeedToCheck {
  return {
    id,
    feedUrl: `https://${id}.example/feed.xml`,
    title: `${id} Feed`,
    htmlUrl: null,
    etag: null,
    lastModified: null,
    lastSuccessfulPollAt: null,
    lastNewItemDiscoveredAt: null,
    initialBackloadCompletedAt: null,
    nextPollAt: null,
    consecutiveErrors: 0,
    checkIntervalMinutes: 30,
    ...overrides,
  };
}

/** Seeds a Feed and its Cycle Run so FeedPoller can record a durable attempt. */
async function seedAttempt(feed: FeedToCheck, cycleRunId: string) {
  const db = getDb(env.DB);
  await db.insert(feeds).values({
    id: feed.id,
    feedUrl: feed.feedUrl,
    title: feed.title,
    htmlUrl: feed.htmlUrl,
    etag: feed.etag,
    lastModified: feed.lastModified,
    lastSuccessfulPollAt: feed.lastSuccessfulPollAt,
    lastNewItemDiscoveredAt: feed.lastNewItemDiscoveredAt,
    initialBackloadCompletedAt: feed.initialBackloadCompletedAt,
    nextPollAt: feed.nextPollAt,
    consecutiveErrors: feed.consecutiveErrors,
    checkIntervalMinutes: feed.checkIntervalMinutes,
  });
  await db.insert(cycleRuns).values({
    id: cycleRunId,
    ranAt: 1_735_732_800_000,
    startedAt: 1_735_732_800_000,
    triggerReason: "scheduled",
    status: "running",
  });
}

/** Seeds subscribed Feeds in due-time order so the ninth lands in the next batch. */
async function seedDueFeeds(count: number): Promise<Array<FeedToCheck>> {
  const dueFeeds = Array.from({ length: count }, (_, index) =>
    feedInput(`batch-feed-${index + 1}`, { nextPollAt: index + 1 }),
  );
  const db = getDb(env.DB);
  const userId = "batch-user";

  await db
    .insert(users)
    .values({ id: userId, email: "batch@example.test", createdAt: 0 });
  await db.insert(feeds).values(
    dueFeeds.map(({ id, feedUrl, title, nextPollAt }) => ({
      id,
      feedUrl,
      title,
      nextPollAt,
    })),
  );
  await db
    .insert(subscriptions)
    .values(
      dueFeeds.map(({ id }) => ({ id: `sub-${id}`, userId, feedId: id })),
    );

  return dueFeeds;
}

interface StoredAttempt {
  outcome: string | null;
  new_items: number;
  error_class: string | null;
  http_status: number | null;
  parser_status: string | null;
  diagnostic: string | null;
  started_at: number;
  completed_at: number | null;
}

/** Reads the persisted public outcome of one logical Feed attempt. */
async function readAttempt(id: string) {
  return env.DB.prepare(
    `SELECT outcome, new_items, error_class, http_status, parser_status, diagnostic,
            started_at, completed_at
       FROM feed_poll_attempts WHERE id = ?`,
  )
    .bind(id)
    .first<StoredAttempt>();
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM item_state");
  await env.DB.exec("DELETE FROM api_tokens");
  await env.DB.exec("DELETE FROM subscriptions");
  await env.DB.exec("DELETE FROM items");
  await env.DB.exec("DELETE FROM feed_poll_attempts");
  await env.DB.exec("DELETE FROM feeds");
  await env.DB.exec("DELETE FROM cycle_runs");
  await env.DB.exec("DELETE FROM users");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("durable Feed attempt outcomes", () => {
  it("completes an empty initial backload without claiming a new Item", async () => {
    const checkedAt = 1_735_732_800_000;
    const feed = feedInput("empty-initial");
    await seedAttempt(feed, "cycle-empty-initial");

    const poller = createFeedPoller(
      env.DB,
      { get: async () => new Response(EMPTY_RSS) },
      { publish() {} },
      () => checkedAt,
    );

    await expect(
      poller.poll(feed, {
        cycleRunId: "cycle-empty-initial",
        attemptId: "attempt-empty-initial",
      }),
    ).resolves.toMatchObject({ outcome: "unchanged", newItems: 0 });

    const stored = await env.DB.prepare(
      `SELECT last_successful_poll_at, last_new_item_discovered_at,
              initial_backload_completed_at, next_poll_at
         FROM feeds WHERE id = ?`,
    )
      .bind(feed.id)
      .first();

    expect(stored).toEqual({
      last_successful_poll_at: checkedAt,
      last_new_item_discovered_at: null,
      initial_backload_completed_at: checkedAt,
      next_poll_at: checkedAt + 60 * 60 * 1000,
    });
  });

  it("commits no-new-Items separately from conditional not-modified", async () => {
    const unchanged = feedInput("unchanged");
    const notModified = feedInput("not-modified", { etag: 'W/"known"' });
    await seedAttempt(unchanged, "cycle-unchanged");
    await seedAttempt(notModified, "cycle-not-modified");

    const unchangedPoller = createFeedPoller(
      env.DB,
      { get: async () => new Response(EMPTY_RSS) },
      { publish() {} },
      () => 1_735_732_800_000,
    );

    const notModifiedPoller = createFeedPoller(
      env.DB,
      { get: async () => new Response(null, { status: 304 }) },
      { publish() {} },
      () => 1_735_732_800_000,
    );

    await unchangedPoller.poll(unchanged, {
      cycleRunId: "cycle-unchanged",
      attemptId: "attempt-unchanged",
    });
    await notModifiedPoller.poll(notModified, {
      cycleRunId: "cycle-not-modified",
      attemptId: "attempt-not-modified",
    });

    expect(await readAttempt("attempt-unchanged")).toMatchObject({
      outcome: "unchanged",
      new_items: 0,
      parser_status: "success",
      error_class: null,
      http_status: 200,
    });
    expect(await readAttempt("attempt-not-modified")).toMatchObject({
      outcome: "not_modified",
      new_items: 0,
      parser_status: "not_attempted",
      error_class: null,
      http_status: 304,
    });
  });

  it("resets Feed error health on 304 before counting later transient failures", async () => {
    const feed = feedInput("recovering", {
      etag: 'W/"known"',
      lastModified: "Wed, 01 Jan 2025 12:00:00 GMT",
    });

    await seedAttempt(feed, "cycle-recovering");
    let checkedAt = 1_735_732_800_000;

    const transport = {
      get: vi.fn(async () => new Response(null, { status: 503 })),
    };

    const poller = createFeedPoller(
      env.DB,
      transport,
      { publish() {} },
      () => checkedAt,
    );

    for (let index = 1; index <= 4; index++) {
      const attemptId = `attempt-failure-${index}`;

      await expect(
        poller.poll(feed, { cycleRunId: "cycle-recovering", attemptId }),
      ).resolves.toMatchObject({ outcome: "failed" });
      expect(await readAttempt(attemptId)).toMatchObject({
        outcome: "failed",
        error_class: "http",
        http_status: 503,
        completed_at: checkedAt,
      });
      checkedAt += 60_000;
    }

    const db = getDb(env.DB);

    const [beforeRecovery] = await db
      .select()
      .from(feeds)
      .where(eq(feeds.id, feed.id));

    expect(beforeRecovery).toMatchObject({
      consecutiveErrors: 4,
      deactivatedAt: null,
    });
    expect(beforeRecovery.lastError).toBeTruthy();

    transport.get.mockResolvedValueOnce(new Response(null, { status: 304 }));
    await expect(
      poller.poll(feed, {
        cycleRunId: "cycle-recovering",
        attemptId: "attempt-recovery",
      }),
    ).resolves.toMatchObject({ outcome: "not_modified" });

    const [recovered] = await db
      .select()
      .from(feeds)
      .where(eq(feeds.id, feed.id));

    expect(recovered).toMatchObject({
      consecutiveErrors: 0,
      lastError: null,
      deactivatedAt: null,
      lastSuccessfulPollAt: checkedAt,
      checkIntervalMinutes: 60,
      nextPollAt: checkedAt + 3_600_000,
      etag: feed.etag,
      lastModified: feed.lastModified,
      initialBackloadCompletedAt: null,
      lastNewItemDiscoveredAt: null,
    });
    expect(await readAttempt("attempt-recovery")).toMatchObject({
      outcome: "not_modified",
      new_items: 0,
      error_class: null,
      diagnostic: null,
      http_status: 304,
      parser_status: "not_attempted",
      completed_at: checkedAt,
    });

    checkedAt += 60_000;
    await expect(
      poller.poll(feed, {
        cycleRunId: "cycle-recovering",
        attemptId: "attempt-later-failure",
      }),
    ).resolves.toMatchObject({ outcome: "failed" });

    const [afterFailure] = await db
      .select()
      .from(feeds)
      .where(eq(feeds.id, feed.id));

    expect(afterFailure).toMatchObject({
      consecutiveErrors: 1,
      deactivatedAt: null,
    });
    expect(afterFailure.lastError).toBeTruthy();
    expect(await readAttempt("attempt-later-failure")).toMatchObject({
      outcome: "failed",
      error_class: "http",
      http_status: 503,
      completed_at: checkedAt,
    });
  });

  it("commits rate limiting separately from classified Feed failures", async () => {
    const cases: Array<{
      id: string;
      transport: FeedTransport;
      outcome: string;
      errorClass: string | null;
      httpStatus: number | null;
      parserStatus: string;
    }> = [
      {
        id: "rate-limited",
        transport: {
          get: async () => new Response(null, { status: 429 }),
        },
        outcome: "rate_limited",
        errorClass: null,
        httpStatus: 429,
        parserStatus: "not_attempted",
      },
      {
        id: "network-failure",
        transport: {
          get: async () => {
            throw new Error(
              `request failed for https://user:password@feeds.example/rss?token=${"s".repeat(700)}`,
            );
          },
        },
        outcome: "failed",
        errorClass: "network",
        httpStatus: null,
        parserStatus: "not_attempted",
      },
      {
        id: "http-failure",
        transport: {
          get: async () => new Response(null, { status: 503 }),
        },
        outcome: "failed",
        errorClass: "http",
        httpStatus: 503,
        parserStatus: "not_attempted",
      },
      {
        id: "parse-failure",
        transport: {
          get: async () => new Response("this is not a feed"),
        },
        outcome: "failed",
        errorClass: "parse",
        httpStatus: 200,
        parserStatus: "failure",
      },
    ];

    for (const testCase of cases) {
      const feed = feedInput(testCase.id);
      const cycleRunId = `cycle-${testCase.id}`;
      const attemptId = `attempt-${testCase.id}`;
      await seedAttempt(feed, cycleRunId);

      const poller = createFeedPoller(
        env.DB,
        testCase.transport,
        { publish() {} },
        () => 1_735_732_800_000,
      );

      await poller.poll(feed, { cycleRunId, attemptId });
      const attempt = await readAttempt(attemptId);

      expect(attempt).toMatchObject({
        outcome: testCase.outcome,
        error_class: testCase.errorClass,
        http_status: testCase.httpStatus,
        parser_status: testCase.parserStatus,
      });
      expect(attempt?.completed_at).not.toBeNull();
    }

    const networkAttempt = await readAttempt("attempt-network-failure");
    expect(String(networkAttempt?.diagnostic).length).toBeLessThanOrEqual(500);
    expect(networkAttempt?.diagnostic).not.toContain("token=");
    expect(networkAttempt?.diagnostic).not.toContain("user:password");
    expect(networkAttempt?.diagnostic).not.toContain("s".repeat(100));
  });

  it("classifies an abort during body consumption without leaving the attempt running", async () => {
    const feed = feedInput("body-failure");
    await seedAttempt(feed, "cycle-body-failure");
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("<rss>"));
        },
        pull(controller) {
          controller.error(
            new DOMException("body stream aborted", "AbortError"),
          );
        },
      }),
    );

    const poller = createFeedPoller(
      env.DB,
      { get: async () => response },
      { publish() {} },
      () => 1_735_732_800_000,
    );

    const result = await poller.poll(feed, {
      cycleRunId: "cycle-body-failure",
      attemptId: "attempt-body-failure",
    });

    expect(result).toMatchObject({
      outcome: "failed",
      errorClass: "network",
    });
    expect(await readAttempt("attempt-body-failure")).toMatchObject({
      outcome: "failed",
      error_class: "network",
      http_status: 200,
      parser_status: "not_attempted",
      diagnostic: "body stream aborted",
    });
  });

  it("returns a committed attempt on retry without repeating HTTP or observers", async () => {
    const feed = feedInput("retry");
    await seedAttempt(feed, "cycle-retry");

    const observer = {
      publish: vi.fn(() => {
        throw new Error("AE down");
      }),
    };

    const firstTransport = {
      get: vi.fn(async () => new Response(ONE_ITEM_RSS)),
    };

    const attempt = {
      cycleRunId: "cycle-retry",
      attemptId: "attempt-retry",
    };

    const firstPoller = createFeedPoller(
      env.DB,
      firstTransport,
      observer,
      () => 1_735_732_800_000,
    );

    await expect(firstPoller.poll(feed, attempt)).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });

    const retryTransport = {
      get: vi.fn(async () => {
        throw new Error("HTTP must not repeat");
      }),
    };

    const retryObserver = { publish: vi.fn() };

    const retryPoller = createFeedPoller(
      env.DB,
      retryTransport,
      retryObserver,
      () => 1_735_732_800_001,
    );

    await expect(retryPoller.poll(feed, attempt)).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });
    expect(retryTransport.get).not.toHaveBeenCalled();
    expect(retryObserver.publish).not.toHaveBeenCalled();
  });

  it("returns the committed winner when runtime retries repeat HTTP", async () => {
    const feed = feedInput("overlap");
    await seedAttempt(feed, "cycle-overlap");
    let resolveSuccess: (response: Response) => void = () => {};

    let resolveNotModified: (response: Response) => void = () => {};

    const successResponse = new Promise<Response>((resolve) => {
      resolveSuccess = resolve;
    });

    const notModifiedResponse = new Promise<Response>((resolve) => {
      resolveNotModified = resolve;
    });

    const successTransport = { get: vi.fn(() => successResponse) };
    const notModifiedTransport = { get: vi.fn(() => notModifiedResponse) };
    const successObserver = { publish: vi.fn() };
    const notModifiedObserver = { publish: vi.fn() };

    const attempt = {
      cycleRunId: "cycle-overlap",
      attemptId: "attempt-overlap",
    };

    const successPoll = createFeedPoller(
      env.DB,
      successTransport,
      successObserver,
      () => 1_735_732_800_000,
    ).poll(feed, attempt);

    const notModifiedPoll = createFeedPoller(
      env.DB,
      notModifiedTransport,
      notModifiedObserver,
      () => 1_735_732_800_001,
    ).poll(feed, attempt);

    await vi.waitFor(() => {
      expect(successTransport.get).toHaveBeenCalledOnce();
      expect(notModifiedTransport.get).toHaveBeenCalledOnce();
    });

    resolveSuccess(new Response(ONE_ITEM_RSS));
    await expect(successPoll).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });
    resolveNotModified(new Response(null, { status: 304 }));
    await expect(notModifiedPoll).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });

    expect(await readAttempt(attempt.attemptId)).toMatchObject({
      outcome: "new_items",
      new_items: 1,
    });
    expect(
      successObserver.publish.mock.calls.map(([event]) => event.kind),
    ).toEqual(["feedAttemptCompleted", "feedPolled"]);
    expect(notModifiedObserver.publish).not.toHaveBeenCalled();
  });

  it("lets only one Cycle Run own a Feed while its lease is active", async () => {
    const feed = feedInput("contended");
    await seedAttempt(feed, "cycle-owner");
    await getDb(env.DB).insert(cycleRuns).values({
      id: "cycle-contender",
      ranAt: 1_735_732_800_001,
      startedAt: 1_735_732_800_001,
      triggerReason: "forced",
      status: "running",
    });
    let releaseOwner: (response: Response) => void = () => {};

    const ownerResponse = new Promise<Response>((resolve) => {
      releaseOwner = resolve;
    });

    const ownerTransport = { get: vi.fn(() => ownerResponse) };

    const contenderTransport = {
      get: vi.fn(async () => new Response(null, { status: 304 })),
    };

    const ownerPoll = createFeedPoller(
      env.DB,
      ownerTransport,
      { publish() {} },
      () => 1_735_732_800_000,
    ).poll(feed, {
      cycleRunId: "cycle-owner",
      attemptId: "attempt-owner",
    });

    await vi.waitFor(() => expect(ownerTransport.get).toHaveBeenCalledOnce());

    const contenderResult = await createFeedPoller(
      env.DB,
      contenderTransport,
      { publish() {} },
      () => 1_735_732_800_001,
    ).poll(feed, {
      cycleRunId: "cycle-contender",
      attemptId: "attempt-contender",
    });

    releaseOwner(new Response(ONE_ITEM_RSS));

    await expect(ownerPoll).resolves.toMatchObject({ outcome: "new_items" });
    expect(contenderResult).toEqual({
      feedId: feed.id,
      feedTitle: feed.title,
      outcome: "skipped",
    });
    expect(contenderTransport.get).not.toHaveBeenCalled();
  });

  it("does not skip an attempt acquired by a concurrent retry", async () => {
    const feed = feedInput("skip-race");
    await seedAttempt(feed, "cycle-current-owner");
    await getDb(env.DB).insert(cycleRuns).values({
      id: "cycle-racing-attempt",
      ranAt: 1_735_732_800_001,
      startedAt: 1_735_732_800_001,
      triggerReason: "forced",
      status: "running",
    });
    let releaseOwner: (response: Response) => void = () => {};

    const ownerResponse = new Promise<Response>((resolve) => {
      releaseOwner = resolve;
    });

    const ownerTransport = { get: vi.fn(() => ownerResponse) };

    const ownerPoll = createFeedPoller(
      env.DB,
      ownerTransport,
      { publish() {} },
      () => 1_735_732_800_000,
    ).poll(feed, {
      cycleRunId: "cycle-current-owner",
      attemptId: "attempt-current-owner",
    });

    await vi.waitFor(() => expect(ownerTransport.get).toHaveBeenCalledOnce());

    let claimFinished: () => void = () => {};

    let returnClaim: () => void = () => {};

    const claimFinishedPromise = new Promise<void>((resolve) => {
      claimFinished = resolve;
    });

    const returnClaimPromise = new Promise<void>((resolve) => {
      returnClaim = resolve;
    });

    let pauseFirstBatch = true;

    const pausingDb: D1Database = {
      prepare(query) {
        return env.DB.prepare(query);
      },
      async batch<T>(statements: Array<D1PreparedStatement>) {
        const results = await env.DB.batch<T>(statements);

        if (pauseFirstBatch) {
          pauseFirstBatch = false;
          claimFinished();
          await returnClaimPromise;
        }

        return results;
      },
      exec(query) {
        return env.DB.exec(query);
      },
      withSession(constraintOrBookmark) {
        return env.DB.withSession(constraintOrBookmark);
      },
      dump() {
        return env.DB.dump();
      },
    };

    const racingAttempt = {
      cycleRunId: "cycle-racing-attempt",
      attemptId: "attempt-racing",
    };

    const firstRuntime = createFeedPoller(
      pausingDb,
      { get: vi.fn() },
      { publish() {} },
      () => 1_735_732_800_001,
    ).poll(feed, racingAttempt);

    await claimFinishedPromise;

    releaseOwner(new Response(EMPTY_RSS));
    await ownerPoll;
    let releaseRetry: (response: Response) => void = () => {};

    const retryResponse = new Promise<Response>((resolve) => {
      releaseRetry = resolve;
    });

    const retryTransport = { get: vi.fn(() => retryResponse) };

    const retryPoll = createFeedPoller(
      env.DB,
      retryTransport,
      { publish() {} },
      () => 1_735_732_800_002,
    ).poll(feed, racingAttempt);

    await vi.waitFor(() => expect(retryTransport.get).toHaveBeenCalledOnce());
    returnClaim();

    await expect(firstRuntime).rejects.toThrow("lost ownership");
    releaseRetry(new Response(ONE_ITEM_RSS));
    await expect(retryPoll).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });
    expect(await readAttempt(racingAttempt.attemptId)).toMatchObject({
      outcome: "new_items",
      new_items: 1,
    });
  });

  it("terminalizes a displaced attempt when another Cycle Run claims its expired lease", async () => {
    const feed = feedInput("expired-owner");
    await seedAttempt(feed, "cycle-stale");
    await getDb(env.DB).insert(cycleRuns).values({
      id: "cycle-recovery",
      ranAt: 1_735_733_100_001,
      startedAt: 1_735_733_100_001,
      triggerReason: "scheduled",
      status: "running",
    });
    let releaseStaleOwner: (response: Response) => void = () => {};

    const staleResponse = new Promise<Response>((resolve) => {
      releaseStaleOwner = resolve;
    });

    const stalePoll = createFeedPoller(
      env.DB,
      { get: vi.fn(() => staleResponse) },
      { publish() {} },
      () => 1_735_732_800_000,
    ).poll(feed, {
      cycleRunId: "cycle-stale",
      attemptId: "attempt-stale",
    });

    await vi.waitFor(async () => {
      expect(await readAttempt("attempt-stale")).not.toBeNull();
    });

    let releaseRecovery: (response: Response) => void = () => {};

    const recoveryResponse = new Promise<Response>((resolve) => {
      releaseRecovery = resolve;
    });

    const recoveryTransport = { get: vi.fn(() => recoveryResponse) };

    const recoveryPoll = createFeedPoller(
      env.DB,
      recoveryTransport,
      { publish() {} },
      () => 1_735_733_100_001,
    ).poll(feed, {
      cycleRunId: "cycle-recovery",
      attemptId: "attempt-recovery",
    });

    await vi.waitFor(() =>
      expect(recoveryTransport.get).toHaveBeenCalledOnce(),
    );
    expect(await readAttempt("attempt-stale")).toMatchObject({
      outcome: "skipped",
      new_items: 0,
      parser_status: "not_attempted",
      completed_at: 1_735_733_100_001,
    });

    const retryTransport = { get: vi.fn() };
    await expect(
      createFeedPoller(
        env.DB,
        retryTransport,
        { publish() {} },
        () => 1_735_733_100_002,
      ).poll(feed, {
        cycleRunId: "cycle-stale",
        attemptId: "attempt-stale",
      }),
    ).resolves.toMatchObject({ outcome: "skipped" });
    expect(retryTransport.get).not.toHaveBeenCalled();

    releaseRecovery(new Response(null, { status: 304 }));
    await expect(recoveryPoll).resolves.toMatchObject({
      outcome: "not_modified",
    });

    const cycles = createPollingCycleManager(env.DB, () => 1_735_733_100_003);
    await expect(cycles.complete("cycle-stale", 1, 1)).resolves.toEqual({
      checkedFeeds: 0,
      skippedFeeds: 1,
      failedFeeds: 0,
      newItems: 0,
    });
    await expect(cycles.complete("cycle-recovery", 1, 1)).resolves.toEqual({
      checkedFeeds: 1,
      skippedFeeds: 0,
      failedFeeds: 0,
      newItems: 0,
    });

    const db = getDb(env.DB);

    const feedAfterRecovery = await db
      .select()
      .from(feeds)
      .where(eq(feeds.id, feed.id));

    releaseStaleOwner(new Response(ONE_ITEM_RSS));
    await expect(stalePoll).resolves.toMatchObject({ outcome: "skipped" });

    expect(await db.select().from(feeds).where(eq(feeds.id, feed.id))).toEqual(
      feedAfterRecovery,
    );
    expect(
      await env.DB.prepare("SELECT count(*) AS count FROM items").first(),
    ).toEqual({
      count: 0,
    });

    expect(await db.select().from(cycleRuns)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "cycle-stale",
          status: "completed",
          skippedFeeds: 1,
        }),
        expect.objectContaining({
          id: "cycle-recovery",
          status: "completed",
          checkedFeeds: 1,
        }),
      ]),
    );
  });

  it("uses current Feed policy after a delayed contender acquires ownership", async () => {
    const selectedFeed = feedInput("delayed-contender");
    await seedAttempt(selectedFeed, "cycle-first-failure");
    await getDb(env.DB).insert(cycleRuns).values({
      id: "cycle-second-failure",
      ranAt: 1_735_732_800_001,
      startedAt: 1_735_732_800_001,
      triggerReason: "scheduled",
      status: "running",
    });

    const failedTransport = {
      get: vi.fn(async () => new Response(null, { status: 503 })),
    };

    await createFeedPoller(
      env.DB,
      failedTransport,
      { publish() {} },
      () => 1_735_732_800_000,
    ).poll(selectedFeed, {
      cycleRunId: "cycle-first-failure",
      attemptId: "attempt-first-failure",
    });
    await createFeedPoller(
      env.DB,
      failedTransport,
      { publish() {} },
      () => 1_735_732_800_001,
    ).poll(selectedFeed, {
      cycleRunId: "cycle-second-failure",
      attemptId: "attempt-second-failure",
    });

    const persistedFeed = await env.DB.prepare(
      "SELECT consecutive_errors FROM feeds WHERE id = ?",
    )
      .bind(selectedFeed.id)
      .first();

    expect(persistedFeed).toEqual({ consecutive_errors: 2 });
  });

  it("resumes an unfinished attempt after expiry and fences a storage limit failure from its old runtime", async () => {
    const feed = feedInput("resumed", { consecutiveErrors: 2 });
    await seedAttempt(feed, "cycle-resumed");
    await getDb(env.DB)
      .update(feeds)
      .set({ lastError: "HTTP 503" })
      .where(eq(feeds.id, feed.id));
    let releaseOldRuntime: (response: Response) => void = () => {};

    let releaseRetry: (response: Response) => void = () => {};

    const oldResponse = new Promise<Response>((resolve) => {
      releaseOldRuntime = resolve;
    });

    const retryResponse = new Promise<Response>((resolve) => {
      releaseRetry = resolve;
    });

    const attempt = {
      cycleRunId: "cycle-resumed",
      attemptId: "attempt-resumed",
    };

    const oldTransport = { get: vi.fn(() => oldResponse) };
    const retryTransport = { get: vi.fn(() => retryResponse) };

    const oldPoll = createFeedPoller(
      env.DB,
      oldTransport,
      { publish() {} },
      () => 1_735_732_800_000,
    ).poll(feed, attempt);

    await vi.waitFor(() => expect(oldTransport.get).toHaveBeenCalledOnce());

    const retryPoll = createFeedPoller(
      env.DB,
      retryTransport,
      { publish() {} },
      () => 1_735_733_100_001,
    ).poll(feed, attempt);

    await vi.waitFor(() => expect(retryTransport.get).toHaveBeenCalledOnce());

    releaseOldRuntime(new Response(rssWithItemTitle("é".repeat(8193))));

    const oldResult = await oldPoll.then(
      () => "committed",
      () => "rejected",
    );

    const [stillOwned] = await getDb(env.DB)
      .select()
      .from(feeds)
      .where(eq(feeds.id, feed.id));

    expect(stillOwned).toMatchObject({
      consecutiveErrors: 2,
      lastError: "HTTP 503",
      lastSuccessfulPollAt: null,
      checkIntervalMinutes: 30,
      pollOwnerAttemptId: attempt.attemptId,
    });
    expect(await readAttempt(attempt.attemptId)).toMatchObject({
      outcome: null,
      completed_at: null,
    });
    releaseRetry(new Response(ONE_ITEM_RSS));

    expect(oldResult).toBe("rejected");
    await expect(retryPoll).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });

    const stored = await env.DB.prepare(
      `SELECT count(*) AS count,
              count(DISTINCT first_ingestion_attempt_id) AS attempts
         FROM items`,
    ).first();

    expect(stored).toEqual({ count: 1, attempts: 1 });
    expect(await readAttempt(attempt.attemptId)).toMatchObject({
      outcome: "new_items",
      new_items: 1,
      http_status: 200,
      completed_at: 1_735_733_100_001,
    });
  });

  it("rolls back Items, Feed health and completion when the database commit fails", async () => {
    const feed = feedInput("atomic-failure", {
      consecutiveErrors: 2,
      checkIntervalMinutes: 60,
    });

    await seedAttempt(feed, "cycle-atomic-failure");
    await env.DB.prepare(`CREATE TRIGGER fail_feed_completion
      BEFORE UPDATE ON feeds
      WHEN NEW.last_successful_poll_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'injected completion failure');
      END`).run();
    const transport = { get: vi.fn(async () => new Response(ONE_ITEM_RSS)) };

    const poller = createFeedPoller(
      env.DB,
      transport,
      { publish() {} },
      () => 1_735_732_800_000,
    );

    const attempt = {
      cycleRunId: "cycle-atomic-failure",
      attemptId: "attempt-atomic-failure",
    };

    await expect(poller.poll(feed, attempt)).rejects.toThrow(
      "injected completion failure",
    );
    await env.DB.exec("DROP TRIGGER fail_feed_completion");

    const itemCount = await env.DB.prepare(
      "SELECT count(*) AS count FROM items",
    ).first<{ count: number }>();

    const persistedFeed = await env.DB.prepare(
      `SELECT last_successful_poll_at, consecutive_errors, check_interval_minutes
         FROM feeds WHERE id = ?`,
    )
      .bind(feed.id)
      .first();

    expect(itemCount?.count).toBe(0);
    expect(await readAttempt(attempt.attemptId)).toMatchObject({
      outcome: null,
      new_items: 0,
      completed_at: null,
    });
    expect(persistedFeed).toEqual({
      last_successful_poll_at: null,
      consecutive_errors: 2,
      check_interval_minutes: 60,
    });

    await expect(poller.poll(feed, attempt)).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });
    expect(transport.get).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      field: "Item title",
      xml: (): string =>
        rssWithItemTitle("é".repeat(8193)).replace("</rss>", ""),
      parserStatus: "fallback",
    },
    {
      field: "Item URL",
      xml: () =>
        ONE_ITEM_RSS.replace(
          "https://example.com/one</link>",
          `${"é".repeat(2800)}</link>`,
        ),
    },
    {
      field: "Item GUID",
      xml: () =>
        ONE_ITEM_RSS.replace(
          "https://example.com/one</guid>",
          `${"a".repeat(16_385)}</guid>`,
        ),
    },
    {
      field: "Item author",
      xml: () =>
        ONE_ITEM_RSS.replace(
          "</guid>",
          `</guid><dc:creator>${"é".repeat(8193)}</dc:creator>`,
        ),
    },
    {
      field: "Feed title",
      xml: () => ONE_ITEM_RSS.replace("One Item Feed", "é".repeat(8193)),
    },
    {
      field: "Feed home page URL",
      xml: () =>
        ONE_ITEM_RSS.replace(
          "https://example.com</link>",
          `${"é".repeat(2800)}</link>`,
        ),
    },
    {
      field: "Feed ETag",
      xml: (): string => ONE_ITEM_RSS,
      headers: { ETag: `"${"a".repeat(16_384)}"` },
    },
  ])(
    "rejects oversized $field metadata before ingestion",
    async ({ field, xml, headers, parserStatus = "success" }) => {
      const feed = feedInput("metadata");
      const cycleRunId = "cycle-metadata";
      const attemptId = "attempt-metadata";
      await seedAttempt(feed, cycleRunId);
      const poller = createFeedPoller(
        env.DB,
        {
          get: async () => new Response(xml(), { headers }),
        },
        { publish() {} },
        () => 1_735_732_800_000,
      );

      await expect(
        poller.poll(feed, { cycleRunId, attemptId }),
      ).resolves.toMatchObject({
        outcome: "failed",
        errorClass: "parse",
        error: `${field} exceeds the 16384-byte metadata limit`,
      });
      expect(await readAttempt(attemptId)).toMatchObject({
        parser_status: parserStatus,
        new_items: 0,
      });
    },
  );

  it("rejects an oversized JSON row after escaping, then ingests corrected metadata unchanged", async () => {
    const feed = feedInput("item-json-limit");
    const cycleRunId = "cycle-item-json-limit";
    const attempt = { cycleRunId, attemptId: "attempt-item-json-limit" };
    await seedAttempt(feed, cycleRunId);
    const title = '"'.repeat(16 * 1024);
    const content = "\\".repeat(50 * 1024);
    const xml = rssWithItemTitle(title).replace(
      "</guid>",
      `</guid><description>${content}</description>`,
    );
    const transport = { get: vi.fn(async () => new Response(xml)) };
    const poller = createFeedPoller(
      env.DB,
      transport,
      { publish() {} },
      () => 1_735_732_800_000,
    );

    for (let i = 0; i < 2; i++) {
      await expect(poller.poll(feed, attempt)).resolves.toMatchObject({
        outcome: "failed",
        errorClass: "parse",
        error: "Item row exceeds the 131072-byte JSON limit",
      });
    }
    expect(transport.get).toHaveBeenCalledOnce();
    const db = getDb(env.DB);
    expect(
      await db.select().from(feeds).where(eq(feeds.id, feed.id)).get(),
    ).toMatchObject({
      consecutiveErrors: 1,
      lastSuccessfulPollAt: null,
      initialBackloadCompletedAt: null,
    });
    expect(await readAttempt(attempt.attemptId)).toMatchObject({
      parser_status: "success",
      new_items: 0,
    });

    const correctedCycle = "cycle-corrected-item";
    const correctedAttempt = "attempt-corrected-item";
    await db.insert(cycleRuns).values({
      id: correctedCycle,
      ranAt: 1_735_732_800_001,
      triggerReason: "forced",
      status: "running",
    });
    const correctedTitle = "📰".repeat(4096);
    transport.get.mockResolvedValueOnce(
      new Response(rssWithItemTitle(correctedTitle)),
    );
    await expect(
      poller.poll(feed, {
        cycleRunId: correctedCycle,
        attemptId: correctedAttempt,
      }),
    ).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });
    expect(
      await env.DB.prepare(
        "SELECT id, title, first_ingestion_attempt_id FROM items",
      ).all(),
    ).toMatchObject({
      results: [
        {
          id: await deriveItemId("https://example.com/one"),
          title: correctedTitle,
          first_ingestion_attempt_id: correctedAttempt,
        },
      ],
    });
    expect(
      await db.select().from(feeds).where(eq(feeds.id, feed.id)).get(),
    ).toMatchObject({
      consecutiveErrors: 0,
      lastError: null,
    });
  });

  it("parses an in-budget response whose Item JSON would exceed the documented D1 string limit", () => {
    const encoder = new TextEncoder();
    const title = '"'.repeat(1_000_000);
    const xml = rssWithItemTitle(title);
    expect(encoder.encode(xml).length).toBeLessThan(MAX_FEED_RESPONSE_BYTES);

    const parsedTitle = parseFeed(xml).items[0]?.title;
    expect(parsedTitle?.length).toBe(1_000_000);
    // This is serialization only. No provider or local D1 binding receives it.
    const jsonBytes = encoder.encode(
      JSON.stringify([{ title: parsedTitle }]),
    ).length;
    expect(jsonBytes).toBe(2_000_014);
    expect(jsonBytes).toBeGreaterThan(2_000_000);
  });

  it("uses explicit backload completion to admit late Items and reject purged old Items", async () => {
    const firstCheck = 1_735_732_800_000;
    let currentTime = firstCheck;
    const feed = feedInput("backload-policy");
    await seedAttempt(feed, "cycle-empty-backload");
    const transport = { get: vi.fn(async () => new Response(EMPTY_RSS)) };

    const poller = createFeedPoller(
      env.DB,
      transport,
      { publish() {} },
      () => currentTime,
    );

    await poller.poll(feed, {
      cycleRunId: "cycle-empty-backload",
      attemptId: "attempt-empty-backload",
    });

    currentTime += 2 * 60 * 60 * 1000;
    await getDb(env.DB).insert(cycleRuns).values({
      id: "cycle-late-items",
      ranAt: currentTime,
      startedAt: currentTime,
      triggerReason: "forced",
      status: "running",
    });
    transport.get.mockResolvedValueOnce(
      new Response(`<?xml version="1.0"?><rss version="2.0"><channel>
        <title>Late Feed</title><link>https://example.com</link>
        <item><title>Late Item</title><link>https://example.com/late</link>
          <guid>late-item</guid><pubDate>${new Date(firstCheck - 60 * 60 * 1000).toUTCString()}</pubDate></item>
        <item><title>Purged Old Item</title><link>https://example.com/old</link>
          <guid>purged-old-item</guid><pubDate>${new Date(firstCheck - 25 * 60 * 60 * 1000).toUTCString()}</pubDate></item>
      </channel></rss>`),
    );

    const refreshedFeed = await getDb(env.DB)
      .select()
      .from(feeds)
      .where(eq(feeds.id, feed.id))
      .get();

    if (!refreshedFeed) {
      throw new Error("Expected the seeded Feed to exist");
    }

    await expect(
      poller.poll(refreshedFeed, {
        cycleRunId: "cycle-late-items",
        attemptId: "attempt-late-items",
      }),
    ).resolves.toMatchObject({ outcome: "new_items", newItems: 1 });

    const stored = await env.DB.prepare(
      `SELECT title FROM items WHERE feed_id = ? ORDER BY title`,
    )
      .bind(feed.id)
      .all();

    expect(stored.results).toEqual([{ title: "Late Item" }]);

    const state = await env.DB.prepare(
      `SELECT last_successful_poll_at, last_new_item_discovered_at,
              initial_backload_completed_at, next_poll_at
         FROM feeds WHERE id = ?`,
    )
      .bind(feed.id)
      .first();

    expect(state).toEqual({
      last_successful_poll_at: currentTime,
      last_new_item_discovered_at: currentTime,
      initial_backload_completed_at: firstCheck,
      next_poll_at: currentTime + 30 * 60 * 1000,
    });
  });

  it("atomically completes a large Feed and replays its committed result", async () => {
    const feed = feedInput("large");
    await seedAttempt(feed, "cycle-large");

    const transport = {
      get: vi.fn(async () => new Response(rssWithItems(250))),
    };

    const attempt = {
      cycleRunId: "cycle-large",
      attemptId: "attempt-large",
    };

    const poller = createFeedPoller(
      env.DB,
      transport,
      { publish() {} },
      () => 1_735_732_800_000,
    );

    await expect(poller.poll(feed, attempt)).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 250,
    });
    await expect(poller.poll(feed, attempt)).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 250,
    });

    const stored = await env.DB.prepare(
      `SELECT count(*) AS count,
              count(DISTINCT first_ingestion_attempt_id) AS attempts
         FROM items`,
    ).first<{ count: number; attempts: number }>();

    expect(stored).toEqual({ count: 250, attempts: 1 });
    expect(transport.get).toHaveBeenCalledTimes(1);
  });
});

describe("Cycle Run outcomes", () => {
  /** Runs the actual Workflow entrypoint with local D1 and a deterministic transport. */
  async function runWorkflow(
    instanceId: string,
    triggerReason: "scheduled" | "manual" | "forced",
    step = immediateStep(),
    bindings = workflowEnv(),
  ) {
    await runFeedPollingWorkflow(
      bindings,
      {
        instanceId,
        workflowName: "feed-polling",
        timestamp: new Date(1_735_732_800_000),
        payload: { triggerReason },
      },
      step,
    );
  }

  it("keeps a successful poll and recovers a failed summary send on an empty cycle", async () => {
    const [feed] = await seedDueFeeds(1);
    await env.DB.exec("UPDATE summary_settings SET enabled = 1");
    await env.DB.exec(
      "INSERT INTO summary_rules (hostname, enabled, created_at, updated_at) VALUES ('article.test', 1, 0, 0)",
    );
    const rss = `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>News</title>
      <item><title>First</title><link>https://article.test/post</link>
      <content:encoded><![CDATA[<p>Full article</p>]]></content:encoded></item></channel></rss>`;
    const fetch = vi.fn(async () => new Response(rss));
    vi.stubGlobal("fetch", fetch);
    const sendBatch = vi.fn(async () => {
      throw new Error("offline");
    });
    const bindings = workflowEnv({ SUMMARY_QUEUE: { sendBatch } });
    await runWorkflow("first", "scheduled", immediateStep(), bindings);
    expect(await readAttempt("first:" + feed.id)).toMatchObject({
      outcome: "new_items",
      new_items: 1,
    });
    const row = await env.DB.prepare(
      "SELECT item_id, status, requires_retrieval FROM item_summaries",
    ).first();
    expect(row).toMatchObject({ status: "pending", requires_retrieval: 0 });
    const health = await env.DB.prepare("SELECT * FROM feeds").first();
    expect(health).toMatchObject({
      consecutive_errors: 0,
      deactivated_at: null,
    });
    await runWorkflow("empty", "scheduled", immediateStep(), bindings);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sendBatch).toHaveBeenCalledTimes(2);
    expect(sendBatch).toHaveBeenLastCalledWith([{ body: row?.item_id }]);
    expect(await env.DB.prepare("SELECT * FROM feeds").first()).toEqual(health);
  });

  it("records an oversized Feed failure before polling the ninth Feed in a later batch", async () => {
    const dueFeeds = await seedDueFeeds(9);
    const [oversizedFeed] = dueFeeds;
    const ninthFeed = dueFeeds.at(8);

    if (!ninthFeed) {
      throw new Error("The test needs a Feed in the second batch");
    }

    const encoder = new TextEncoder();
    const validXml = encoder.encode(ONE_ITEM_RSS);
    const fixture = streamedFeedResponse([
      validXml,
      ...feedPadding(MAX_FEED_RESPONSE_BYTES - validXml.length),
      encoder.encode(" <!-- dummy body marker -->"),
      encoder.encode("not read"),
    ]);
    const cycleId = "oversized-feed-cycle";
    const diagnostic = "Feed response exceeds the 3145728-byte limit";
    const steps: Array<string> = [];
    const timeout = vi.spyOn(AbortSignal, "timeout");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === oversizedFeed.feedUrl) {
          return fixture.response;
        }

        return url === ninthFeed.feedUrl
          ? new Response(ONE_ITEM_RSS)
          : new Response(null, { status: 304 });
      }),
    );

    await runWorkflow(
      cycleId,
      "scheduled",
      stepWithBefore(async (name) => {
        steps.push(name);

        if (name === "fetch-batch-1") {
          expect(
            await readAttempt(`${cycleId}:${oversizedFeed.id}`),
          ).toMatchObject({
            outcome: "failed",
            error_class: "network",
            http_status: 200,
            parser_status: "not_attempted",
            diagnostic,
            new_items: 0,
          });
          expect(fixture.cancel).toHaveBeenCalledOnce();
        }
      }),
    );

    expect(steps).toEqual([
      "get-due-feeds",
      "fetch-batch-0",
      "fetch-batch-1",
      "record-cycle",
      "dispatch-summaries",
    ]);
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(await readAttempt(`${cycleId}:${ninthFeed.id}`)).toMatchObject({
      outcome: "new_items",
      new_items: 1,
    });
    const db = getDb(env.DB);
    const [failedFeed] = await db
      .select()
      .from(feeds)
      .where(eq(feeds.id, oversizedFeed.id));
    expect(failedFeed).toMatchObject({
      lastError: diagnostic,
      consecutiveErrors: 1,
      lastSuccessfulPollAt: null,
    });
    const [cycle] = await db
      .select()
      .from(cycleRuns)
      .where(eq(cycleRuns.id, cycleId));
    expect(cycle).toMatchObject({
      status: "completed",
      checkedFeeds: 9,
      failedFeeds: 1,
      newItems: 1,
    });
  });

  it("records oversized Item metadata before polling the ninth Feed in a later batch", async () => {
    const dueFeeds = await seedDueFeeds(9);
    const [oversizedFeed] = dueFeeds;
    const ninthFeed = dueFeeds.at(8);

    if (!ninthFeed) {
      throw new Error("The test needs a Feed in the second batch");
    }

    const db = getDb(env.DB);
    await db
      .update(feeds)
      .set({ consecutiveErrors: 4, etag: '"old"' })
      .where(eq(feeds.id, oversizedFeed.id));
    const oversizedTitle = "dummy upstream title " + "é".repeat(8192);
    const xml = rssWithItemTitle(oversizedTitle).replace(
      "<item>",
      "<item><title>Valid sibling</title><guid>valid-sibling</guid></item><item>",
    );
    const cycleId = "oversized-metadata-cycle";
    const diagnostic = "Item title exceeds the 16384-byte metadata limit";
    const steps: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === oversizedFeed.feedUrl) {
          return new Response(xml, { headers: { ETag: '"new"' } });
        }

        return url === ninthFeed.feedUrl
          ? new Response(ONE_ITEM_RSS)
          : new Response(null, { status: 304 });
      }),
    );

    await runWorkflow(
      cycleId,
      "scheduled",
      stepWithBefore(async (name) => {
        steps.push(name);

        if (name === "fetch-batch-1") {
          expect(
            await readAttempt(`${cycleId}:${oversizedFeed.id}`),
          ).toMatchObject({
            outcome: "failed",
            error_class: "parse",
            http_status: 200,
            parser_status: "success",
            diagnostic,
            new_items: 0,
          });
        }
      }),
      workflowEnv({ DB: limitItemJsonParameter(1024) }),
    );

    expect(steps).toEqual([
      "get-due-feeds",
      "fetch-batch-0",
      "fetch-batch-1",
      "record-cycle",
      "dispatch-summaries",
    ]);
    expect(await readAttempt(`${cycleId}:${ninthFeed.id}`)).toMatchObject({
      outcome: "new_items",
      new_items: 1,
    });
    expect(
      await db.select().from(feeds).where(eq(feeds.id, oversizedFeed.id)).get(),
    ).toMatchObject({
      lastError: diagnostic,
      consecutiveErrors: 5,
      deactivationReason: "automatic_transient",
      lastSuccessfulPollAt: null,
      etag: '"old"',
    });
    expect(
      await env.DB.prepare("SELECT feed_id FROM items").all(),
    ).toMatchObject({
      results: [{ feed_id: ninthFeed.id }],
    });
    expect(
      await db.select().from(cycleRuns).where(eq(cycleRuns.id, cycleId)).get(),
    ).toMatchObject({
      status: "completed",
      checkedFeeds: 9,
      failedFeeds: 1,
      newItems: 1,
    });
  });

  it("persists a completed empty run without manufacturing Feed attempts", async () => {
    vi.stubGlobal("fetch", vi.fn());

    await runWorkflow("empty-cycle", "scheduled");

    const cycle = await env.DB.prepare(
      `SELECT status, outcome, active_feeds, selected_feeds, checked_feeds,
              failed_feeds, skipped_feeds, new_items, completed_at
         FROM cycle_runs WHERE id = ?`,
    )
      .bind("empty-cycle")
      .first();

    const attempts = await env.DB.prepare(
      "SELECT count(*) AS count FROM feed_poll_attempts",
    ).first<{ count: number }>();

    expect(cycle).toMatchObject({
      status: "completed",
      outcome: "empty",
      active_feeds: 0,
      selected_feeds: 0,
      checked_feeds: 0,
      failed_feeds: 0,
      skipped_feeds: 0,
      new_items: 0,
    });
    expect(cycle?.completed_at).not.toBeNull();
    expect(attempts?.count).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("selects distinct due Feeds and forced runs bypass only due time", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values([
      { id: "user-a", email: "a@example.com", createdAt: now },
      { id: "user-b", email: "b@example.com", createdAt: now },
    ]);
    await db.insert(feeds).values([
      {
        id: "due-feed",
        feedUrl: "https://due.example/feed.xml",
        title: "Due Feed",
        nextPollAt: null,
      },
      {
        id: "not-due-feed",
        feedUrl: "https://not-due.example/feed.xml",
        title: "Not Due Feed",
        nextPollAt: now + 240 * 60_000,
        checkIntervalMinutes: 240,
      },
      {
        id: "inactive-feed",
        feedUrl: "https://inactive.example/feed.xml",
        title: "Inactive Feed",
        deactivatedAt: now,
      },
    ]);
    await db.insert(subscriptions).values([
      { id: "sub-a-due", userId: "user-a", feedId: "due-feed" },
      { id: "sub-b-due", userId: "user-b", feedId: "due-feed" },
      { id: "sub-not-due", userId: "user-a", feedId: "not-due-feed" },
      { id: "sub-inactive", userId: "user-a", feedId: "inactive-feed" },
    ]);

    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(
          async () => new Response(EMPTY_RSS, { status: 200 }),
        ),
    );

    await runWorkflow("scheduled-cycle", "scheduled");
    await runWorkflow("forced-cycle", "forced");

    const cycles = await env.DB.prepare(
      `SELECT id, active_feeds, selected_feeds, checked_feeds, failed_feeds,
              skipped_feeds, status, outcome
         FROM cycle_runs ORDER BY id`,
    ).all();

    expect(cycles.results).toEqual([
      {
        id: "forced-cycle",
        active_feeds: 2,
        selected_feeds: 2,
        checked_feeds: 2,
        failed_feeds: 0,
        skipped_feeds: 0,
        status: "completed",
        outcome: "completed",
      },
      {
        id: "scheduled-cycle",
        active_feeds: 2,
        selected_feeds: 1,
        checked_feeds: 1,
        failed_feeds: 0,
        skipped_feeds: 0,
        status: "completed",
        outcome: "completed",
      },
    ]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("applies the same ownership rule to scheduled and forced Cycle Runs", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values({
      id: "overlap-user",
      email: "overlap@example.com",
      createdAt: now,
    });
    await db.insert(feeds).values({
      id: "overlap-feed",
      feedUrl: "https://overlap.example/feed.xml",
      title: "Overlap Feed",
    });
    await db.insert(subscriptions).values({
      id: "overlap-subscription",
      userId: "overlap-user",
      feedId: "overlap-feed",
    });
    let releaseScheduled: (response: Response) => void = () => {};

    const scheduledResponse = new Promise<Response>((resolve) => {
      releaseScheduled = resolve;
    });

    const fetchMock = vi.fn(() => scheduledResponse);
    vi.stubGlobal("fetch", fetchMock);

    const scheduledRun = runWorkflow("scheduled-owner", "scheduled");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await runWorkflow("forced-contender", "forced");
    releaseScheduled(new Response(EMPTY_RSS));
    await scheduledRun;

    const cycles = await env.DB.prepare(
      `SELECT id, checked_feeds, skipped_feeds, status
         FROM cycle_runs ORDER BY id`,
    ).all();

    expect(cycles.results).toEqual([
      {
        id: "forced-contender",
        checked_feeds: 0,
        skipped_feeds: 1,
        status: "completed",
      },
      {
        id: "scheduled-owner",
        checked_feeds: 1,
        skipped_feeds: 0,
        status: "completed",
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reconciles skipped selections without counting them as checked", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values({
      id: "user-a",
      email: "a@example.com",
      createdAt: now,
    });
    await db.insert(feeds).values({
      id: "busy-feed",
      feedUrl: "https://busy.example/feed.xml",
      title: "Busy Feed",
    });
    await db.insert(subscriptions).values({
      id: "sub-busy",
      userId: "user-a",
      feedId: "busy-feed",
    });

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const step = stepWithBefore(async (name) => {
      if (name.startsWith("fetch-batch-")) {
        await db
          .update(feeds)
          .set({ deactivatedAt: now })
          .where(eq(feeds.id, "busy-feed"));
      }
    });

    await runFeedPollingWorkflow(
      workflowEnv(),
      {
        instanceId: "skipped-cycle",
        workflowName: "feed-polling",
        timestamp: new Date(now),
        payload: { triggerReason: "scheduled" },
      },
      step,
    );

    const cycle = await env.DB.prepare(
      `SELECT selected_feeds, checked_feeds, failed_feeds, skipped_feeds,
              status, outcome
         FROM cycle_runs WHERE id = ?`,
    )
      .bind("skipped-cycle")
      .first();

    expect(cycle).toEqual({
      selected_feeds: 1,
      checked_feeds: 0,
      failed_feeds: 0,
      skipped_feeds: 1,
      status: "completed",
      outcome: "completed",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("recovers when Feed completion commits before the Workflow acknowledges it", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values({
      id: "retry-user",
      email: "retry@example.com",
      createdAt: now,
    });
    await db.insert(feeds).values({
      id: "retry-feed",
      feedUrl: "https://retry.example/feed.xml",
      title: "Retry Feed",
    });
    await db.insert(subscriptions).values({
      id: "retry-subscription",
      userId: "retry-user",
      feedId: "retry-feed",
    });
    const fetchMock = vi.fn(async () => new Response(ONE_ITEM_RSS));
    vi.stubGlobal("fetch", fetchMock);
    const completedSteps = new Map<string, object | void>();
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
    let loseFetchAcknowledgment = true;

    // Caches acknowledged Workflow steps while replaying the unacknowledged Feed step.
    const retryingStep: WorkflowStepRunner = {
      async do<T extends object | void>(
        name: string,
        callback: () => Promise<T>,
      ): Promise<T> {
        if (completedSteps.has(name)) {
          // SAFETY: A Workflow step name always identifies the same callback and result type.
          return completedSteps.get(name) as T;
        }

        const result = await callback();

        if (name.startsWith("fetch-batch-") && loseFetchAcknowledgment) {
          loseFetchAcknowledgment = false;
          throw new Error("acknowledgment lost after commit");
        }

        completedSteps.set(name, result);

        return result;
      },
    };

    const event = {
      instanceId: "retry-cycle",
      workflowName: "feed-polling",
      timestamp: new Date(now),
      payload: { triggerReason: "scheduled" as const },
    };

    const bindings = workflowEnv();

    await expect(
      runFeedPollingWorkflow(bindings, event, retryingStep),
    ).rejects.toThrow("acknowledgment lost after commit");
    await expect(
      runFeedPollingWorkflow(bindings, event, retryingStep),
    ).resolves.toBeUndefined();

    const cycle = await env.DB.prepare(
      `SELECT status, selected_feeds, checked_feeds, failed_feeds, new_items
         FROM cycle_runs WHERE id = ?`,
    )
      .bind("retry-cycle")
      .first();

    const stored = await env.DB.prepare(
      `SELECT count(*) AS count,
              min(first_ingestion_attempt_id) AS attempt_id
         FROM items`,
    ).first();

    expect(cycle).toEqual({
      status: "completed",
      selected_feeds: 1,
      checked_feeds: 1,
      failed_feeds: 0,
      new_items: 1,
    });
    expect(stored).toEqual({
      count: 1,
      attempt_id: "retry-cycle:retry-feed",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const terminalEvents = infoSpy.mock.calls.filter(
      ([message]) => message === "feed polling attempt completed",
    );

    expect(terminalEvents).toHaveLength(1);
    expect(terminalEvents[0]?.[1]).toMatchObject({
      eventName: "feed_attempt_completed",
      cycleRunId: "retry-cycle",
      attemptId: "retry-cycle:retry-feed",
      feedId: "retry-feed",
      outcome: "new_items",
      httpStatus: 200,
      parserStatus: "success",
      newItems: 1,
    });
  });

  it.each([
    {
      outcome: "new_items",
      body: ONE_ITEM_RSS,
      status: 200,
      parserStatus: "success",
      newItems: 1,
      errorClass: null,
      severity: "info",
    },
    {
      outcome: "unchanged",
      body: EMPTY_RSS,
      status: 200,
      parserStatus: "success",
      newItems: 0,
      errorClass: null,
      severity: "info",
    },
    {
      outcome: "not_modified",
      body: null,
      status: 304,
      parserStatus: "not_attempted",
      newItems: 0,
      errorClass: null,
      severity: "info",
    },
    {
      outcome: "rate_limited",
      body: null,
      status: 429,
      parserStatus: "not_attempted",
      newItems: 0,
      errorClass: null,
      severity: "warn",
    },
    {
      outcome: "failed",
      body: null,
      status: 503,
      parserStatus: "not_attempted",
      newItems: 0,
      errorClass: "http",
      severity: "error",
    },
    {
      outcome: "failed",
      body: "<not-a-feed/>",
      status: 200,
      parserStatus: "failure",
      newItems: 0,
      errorClass: "parse",
      severity: "error",
    },
    {
      outcome: "failed",
      body: null,
      status: null,
      parserStatus: "not_attempted",
      newItems: 0,
      errorClass: "network",
      severity: "error",
    },
  ] as const)(
    "emits committed $outcome evidence with HTTP $status at $severity severity",
    async (testCase) => {
      const db = getDb(env.DB);
      const now = Date.now();
      await db.insert(users).values({
        id: "event-user",
        email: "event@example.test",
        createdAt: now,
      });
      await db.insert(feeds).values({
        id: "event-feed",
        feedUrl: "https://event.example/feed.xml",
      });
      await db.insert(subscriptions).values({
        id: "event-subscription",
        userId: "event-user",
        feedId: "event-feed",
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          if (testCase.status === null) {
            throw new Error("Network unavailable");
          }

          return new Response(testCase.body, { status: testCase.status });
        }),
      );

      const logs = {
        info: vi.spyOn(logger, "info").mockImplementation(() => {}),
        warn: vi.spyOn(logger, "warn").mockImplementation(() => {}),
        error: vi.spyOn(logger, "error").mockImplementation(() => {}),
      };

      await runFeedPollingWorkflow(
        workflowEnv(),
        {
          instanceId: "event-cycle",
          workflowName: "feed-polling",
          timestamp: new Date(now),
          payload: { triggerReason: "scheduled" },
        },
        immediateStep(),
      );

      const terminalEvents = Object.values(logs)
        .flatMap((log) => log.mock.calls)
        .filter(([message]) => message === "feed polling attempt completed");

      expect(terminalEvents).toHaveLength(1);

      const expected = {
        eventName: "feed_attempt_completed",
        cycleRunId: "event-cycle",
        attemptId: "event-cycle:event-feed",
        feedId: "event-feed",
        outcome: testCase.outcome,
        errorClass: testCase.errorClass,
        httpStatus: testCase.status,
        parserStatus: testCase.parserStatus,
        newItems: testCase.newItems,
      };

      expect(terminalEvents[0]?.[1]).toMatchObject(expected);
      expect(
        logs[testCase.severity].mock.calls.filter(
          ([message]) => message === "feed polling attempt completed",
        ),
      ).toHaveLength(1);
      expect(terminalEvents[0]?.[1]).not.toHaveProperty("userId");
      expect(terminalEvents[0]?.[1]).not.toHaveProperty("feedTitle");
      expect(await readAttempt("event-cycle:event-feed")).toMatchObject({
        outcome: testCase.outcome,
        error_class: testCase.errorClass,
        http_status: testCase.status,
        parser_status: testCase.parserStatus,
        new_items: testCase.newItems,
      });
    },
  );

  it("logs stable identifiers for not-modified and skipped attempts", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values({
      id: "terminal-log-user",
      email: "terminal-log@example.com",
      createdAt: now,
    });
    await db.insert(feeds).values([
      {
        id: "not-modified-feed",
        feedUrl: "https://not-modified.example/feed.xml",
        title: "Not Modified Feed",
        etag: 'W/"known"',
      },
      {
        id: "skipped-feed",
        feedUrl: "https://skipped.example/feed.xml",
        title: "Skipped Feed",
      },
    ]);
    await db.insert(subscriptions).values([
      {
        id: "not-modified-subscription",
        userId: "terminal-log-user",
        feedId: "not-modified-feed",
      },
      {
        id: "skipped-subscription",
        userId: "terminal-log-user",
        feedId: "skipped-feed",
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 304 })),
    );
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

    const step = stepWithBefore(async (name) => {
      if (name.startsWith("fetch-batch-")) {
        await db
          .update(feeds)
          .set({ deactivatedAt: now })
          .where(eq(feeds.id, "skipped-feed"));
      }
    });

    await runFeedPollingWorkflow(
      workflowEnv(),
      {
        instanceId: "terminal-log-cycle",
        workflowName: "feed-polling",
        timestamp: new Date(now),
        payload: { triggerReason: "scheduled" },
      },
      step,
    );

    const attemptLogs = infoSpy.mock.calls.filter(
      ([message]) => message === "feed polling attempt completed",
    );

    expect(attemptLogs).toHaveLength(2);
    expect(attemptLogs.map(([, context]) => context)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cycleRunId: "terminal-log-cycle",
          eventName: "feed_attempt_completed",
          attemptId: "terminal-log-cycle:not-modified-feed",
          feedId: "not-modified-feed",
          outcome: "not_modified",
          errorClass: null,
          httpStatus: 304,
          parserStatus: "not_attempted",
          newItems: 0,
        }),
        expect.objectContaining({
          cycleRunId: "terminal-log-cycle",
          eventName: "feed_attempt_completed",
          attemptId: "terminal-log-cycle:skipped-feed",
          feedId: "skipped-feed",
          outcome: "skipped",
          errorClass: null,
          httpStatus: null,
          parserStatus: "not_attempted",
          newItems: 0,
        }),
      ]),
    );
  });

  it("emits skipped evidence for an expired predecessor when a new Cycle Run claims the Feed", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values({
      id: "lease-user",
      email: "lease@example.test",
      createdAt: now,
    });
    await db.insert(feeds).values({
      id: "lease-feed",
      feedUrl: "https://lease.example/feed.xml",
      pollOwnerAttemptId: "old-cycle:lease-feed",
      pollFence: 1,
      pollLeaseExpiresAt: now - 1,
    });
    await db.insert(subscriptions).values({
      id: "lease-subscription",
      userId: "lease-user",
      feedId: "lease-feed",
    });
    await db.insert(cycleRuns).values({
      id: "old-cycle",
      ranAt: now - 600_000,
      startedAt: now - 600_000,
      triggerReason: "scheduled",
      status: "running",
    });
    await env.DB.prepare(`INSERT INTO feed_poll_attempts
      (id, cycle_run_id, feed_id, started_at, ownership_fence, new_items)
      VALUES (?, ?, ?, ?, ?, 0)`)
      .bind("old-cycle:lease-feed", "old-cycle", "lease-feed", now - 600_000, 1)
      .run();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 304 })),
    );
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

    await runFeedPollingWorkflow(
      workflowEnv(),
      {
        instanceId: "new-cycle",
        workflowName: "feed-polling",
        timestamp: new Date(now),
        payload: { triggerReason: "scheduled" },
      },
      immediateStep(),
    );

    const terminalEvents = infoSpy.mock.calls.filter(
      ([message]) => message === "feed polling attempt completed",
    );

    expect(terminalEvents).toHaveLength(2);
    expect(terminalEvents.map(([, context]) => context)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventName: "feed_attempt_completed",
          cycleRunId: "old-cycle",
          attemptId: "old-cycle:lease-feed",
          feedId: "lease-feed",
          outcome: "skipped",
          errorClass: null,
          httpStatus: null,
          parserStatus: "not_attempted",
          newItems: 0,
        }),
        expect.objectContaining({
          cycleRunId: "new-cycle",
          attemptId: "new-cycle:lease-feed",
          outcome: "not_modified",
        }),
      ]),
    );
    expect(await readAttempt("old-cycle:lease-feed")).toMatchObject({
      outcome: "skipped",
      parser_status: "not_attempted",
    });
  });

  it("logs committed attempts when another Feed in the batch rejects", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values({
      id: "mixed-batch-user",
      email: "mixed-batch@example.com",
      createdAt: now,
    });
    await db.insert(feeds).values([
      {
        id: "committed-feed",
        feedUrl: "https://committed.example/feed.xml",
        title: "Committed Feed",
        etag: 'W/"known"',
      },
      {
        id: "conflicting-feed",
        feedUrl: "https://conflicting.example/feed.xml",
        title: "Conflicting Feed",
      },
    ]);
    await db.insert(subscriptions).values([
      {
        id: "committed-subscription",
        userId: "mixed-batch-user",
        feedId: "committed-feed",
      },
      {
        id: "conflicting-subscription",
        userId: "mixed-batch-user",
        feedId: "conflicting-feed",
      },
    ]);
    await db.insert(cycleRuns).values({
      id: "conflicting-owner-cycle",
      ranAt: now - 1,
      startedAt: now - 1,
      triggerReason: "scheduled",
      status: "running",
    });
    await env.DB.prepare(
      `INSERT INTO feed_poll_attempts
        (id, cycle_run_id, feed_id, started_at, new_items)
       VALUES (?, ?, ?, ?, 0)`,
    )
      .bind(
        "mixed-batch-cycle:conflicting-feed",
        "conflicting-owner-cycle",
        "conflicting-feed",
        now - 1,
      )
      .run();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 304 })),
    );
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

    await expect(
      runFeedPollingWorkflow(
        workflowEnv(),
        {
          instanceId: "mixed-batch-cycle",
          workflowName: "feed-polling",
          timestamp: new Date(now),
          payload: { triggerReason: "scheduled" },
        },
        immediateStep(),
      ),
    ).rejects.toThrow("has conflicting identity");

    expect(
      infoSpy.mock.calls.find(
        ([message, context]) =>
          message === "feed polling attempt completed" &&
          context?.attemptId === "mixed-batch-cycle:committed-feed",
      )?.[1],
    ).toMatchObject({
      cycleRunId: "mixed-batch-cycle",
      feedId: "committed-feed",
      outcome: "not_modified",
    });
  });

  it("keeps durable failure history and one correlated log when Analytics Engine is down", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values({
      id: "diagnostic-user",
      email: "diagnostic@example.com",
      createdAt: now,
    });
    await db.insert(feeds).values({
      id: "diagnostic-feed",
      feedUrl: "https://diagnostic.example/feed.xml",
      title: "Diagnostic Feed",
    });
    await db.insert(subscriptions).values({
      id: "diagnostic-subscription",
      userId: "diagnostic-user",
      feedId: "diagnostic-feed",
    });
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const analytics: AnalyticsEngineDataset = {
      writeDataPoint() {
        throw new Error("Analytics Engine unavailable");
      },
    };

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

    const event = {
      instanceId: "diagnostic-cycle",
      workflowName: "feed-polling",
      timestamp: new Date(now),
      payload: { triggerReason: "scheduled" as const },
    };

    const bindings = workflowEnv({
      ANALYTICS: analytics,
      ANALYTICS_ENABLED: "true",
    });

    await runFeedPollingWorkflow(bindings, event, immediateStep());
    await runFeedPollingWorkflow(bindings, event, immediateStep());

    const cycle = await env.DB.prepare(
      `SELECT status, outcome, failed_feeds FROM cycle_runs WHERE id = ?`,
    )
      .bind("diagnostic-cycle")
      .first();

    const attempts = await env.DB.prepare(
      `SELECT id, outcome, error_class, http_status
         FROM feed_poll_attempts WHERE cycle_run_id = ?`,
    )
      .bind("diagnostic-cycle")
      .all();

    expect(cycle).toEqual({
      status: "completed",
      outcome: "completed",
      failed_feeds: 1,
    });
    expect(attempts.results).toEqual([
      {
        id: "diagnostic-cycle:diagnostic-feed",
        outcome: "failed",
        error_class: "http",
        http_status: 503,
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const failureLogs = [...warnSpy.mock.calls, ...errorSpy.mock.calls].filter(
      ([message]) => message === "feed polling attempt completed",
    );

    expect(failureLogs).toHaveLength(1);
    expect(failureLogs[0]?.[1]).toMatchObject({
      eventName: "feed_attempt_completed",
      cycleRunId: "diagnostic-cycle",
      attemptId: "diagnostic-cycle:diagnostic-feed",
      feedId: "diagnostic-feed",
      outcome: "failed",
      errorClass: "http",
      httpStatus: 503,
      parserStatus: "not_attempted",
      newItems: 0,
    });
    expect(failureLogs[0]?.[1]).not.toHaveProperty("userId");
  });

  it("emits bounded, credential-redacted diagnostics without logging a credential-bearing Feed URL", async () => {
    const db = getDb(env.DB);
    const now = Date.now();

    const feedUrl =
      "https://private-user:private-password@diagnostic.example/feed.xml?token=private-query#private-fragment";

    const diagnostic = `Cannot fetch ${feedUrl} Authorization: Bearer private-bearer GoogleLogin auth=private-google token=private-token ${"detail ".repeat(200)}`;
    await db.insert(users).values({
      id: "redaction-user",
      email: "redaction@example.test",
      createdAt: now,
    });
    await db.insert(feeds).values({ id: "redaction-feed", feedUrl });
    await db.insert(subscriptions).values({
      id: "redaction-subscription",
      userId: "redaction-user",
      feedId: "redaction-feed",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(diagnostic);
      }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await runFeedPollingWorkflow(
      workflowEnv(),
      {
        instanceId: "redaction-cycle",
        workflowName: "feed-polling",
        timestamp: new Date(now),
        payload: { triggerReason: "scheduled" },
      },
      immediateStep(),
    );

    const terminalEvents = errorSpy.mock.calls
      .map(([output]) => String(output))
      .filter((output) =>
        output.includes('"eventName":"feed_attempt_completed"'),
      );

    expect(terminalEvents).toHaveLength(1);
    const output = terminalEvents[0];

    for (const sensitive of [
      "private-user",
      "private-password",
      "private-query",
      "private-fragment",
      "private-bearer",
      "private-google",
      "private-token",
      "redaction-user",
      "userId",
    ]) {
      expect(output).not.toContain(sensitive);
    }

    expect(output).toContain("[redacted]");
    const stored = await readAttempt("redaction-cycle:redaction-feed");
    expect(stored?.diagnostic).toHaveLength(500);
    expect(output).toContain(JSON.stringify(stored?.diagnostic).slice(1, -1));
    expect(output).toContain('"httpStatus":null');
    expect(output).toContain('"errorClass":"network"');
  });

  it("does not replay polling or lose history when terminal logging throws", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values({
      id: "log-failure-user",
      email: "log-failure@example.test",
      createdAt: now,
    });
    await db.insert(feeds).values({
      id: "log-failure-feed",
      feedUrl: "https://log-failure.example/feed.xml",
    });
    await db.insert(subscriptions).values({
      id: "log-failure-subscription",
      userId: "log-failure-user",
      feedId: "log-failure-feed",
    });
    const fetchMock = vi.fn(async () => new Response(ONE_ITEM_RSS));
    vi.stubGlobal("fetch", fetchMock);

    const infoSpy = vi.spyOn(logger, "info").mockImplementation((message) => {
      if (message === "feed polling attempt completed") {
        throw new Error("Logging unavailable");
      }
    });

    const completedSteps = new Map<string, object | void>();
    let loseAcknowledgment = true;

    // Replays an unacknowledged batch after its terminal logging failed.
    const step: WorkflowStepRunner = {
      async do<T extends object | void>(
        name: string,
        callback: () => Promise<T>,
      ): Promise<T> {
        if (completedSteps.has(name)) {
          // SAFETY: A step name identifies one callback and result type.
          return completedSteps.get(name) as T;
        }

        const result = await callback();

        if (name.startsWith("fetch-batch-") && loseAcknowledgment) {
          loseAcknowledgment = false;
          throw new Error("Acknowledgment lost");
        }

        completedSteps.set(name, result);

        return result;
      },
    };

    const event = {
      instanceId: "log-failure-cycle",
      workflowName: "feed-polling",
      timestamp: new Date(now),
      payload: { triggerReason: "scheduled" as const },
    };

    await expect(
      runFeedPollingWorkflow(workflowEnv(), event, step),
    ).rejects.toThrow("Acknowledgment lost");
    await expect(
      runFeedPollingWorkflow(workflowEnv(), event, step),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(
      infoSpy.mock.calls.filter(
        ([message]) => message === "feed polling attempt completed",
      ),
    ).toHaveLength(1);
    expect(
      await readAttempt("log-failure-cycle:log-failure-feed"),
    ).toMatchObject({ outcome: "new_items", new_items: 1 });
    expect(
      await env.DB.prepare(
        "SELECT status, new_items FROM cycle_runs WHERE id = ?",
      )
        .bind("log-failure-cycle")
        .first(),
    ).toEqual({ status: "completed", new_items: 1 });
  });

  it("leaves interrupted work running instead of completing it as success", async () => {
    const db = getDb(env.DB);
    const now = Date.now();
    await db.insert(users).values({
      id: "user-a",
      email: "a@example.com",
      createdAt: now,
    });
    await db.insert(feeds).values({
      id: "interrupted-feed",
      feedUrl: "https://interrupted.example/feed.xml",
      title: "Interrupted Feed",
    });
    await db.insert(subscriptions).values({
      id: "sub-interrupted",
      userId: "user-a",
      feedId: "interrupted-feed",
    });

    const interruptedStep = stepWithBefore(async (name) => {
      if (name.startsWith("fetch-batch-")) {
        await env.DB.prepare(
          `INSERT INTO feed_poll_attempts
              (id, cycle_run_id, feed_id, started_at, new_items)
             VALUES (?, ?, ?, ?, 0)`,
        )
          .bind(
            "interrupted-cycle:interrupted-feed",
            "interrupted-cycle",
            "interrupted-feed",
            now,
          )
          .run();
        throw new Error("runtime stopped");
      }
    });

    await expect(
      runFeedPollingWorkflow(
        workflowEnv(),
        {
          instanceId: "interrupted-cycle",
          workflowName: "feed-polling",
          timestamp: new Date(now),
          payload: { triggerReason: "scheduled" },
        },
        interruptedStep,
      ),
    ).rejects.toThrow("runtime stopped");

    const cycle = await env.DB.prepare(
      `SELECT status, outcome, selected_feeds, checked_feeds, completed_at
         FROM cycle_runs WHERE id = ?`,
    )
      .bind("interrupted-cycle")
      .first();

    const attempt = await env.DB.prepare(
      `SELECT outcome, completed_at FROM feed_poll_attempts WHERE cycle_run_id = ?`,
    )
      .bind("interrupted-cycle")
      .first();

    expect(cycle).toEqual({
      status: "running",
      outcome: null,
      selected_feeds: 1,
      checked_feeds: 0,
      completed_at: null,
    });
    expect(attempt).toEqual({ outcome: null, completed_at: null });
  });
});
