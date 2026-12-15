import { readerHandler } from "./reader";
import { coverage, summaryHandler } from "./summary-settings";
import { exports } from "cloudflare:workers";
import { Hono } from "hono";
import {
  boolean,
  integer,
  minLength,
  minValue,
  object,
  optional,
  parse,
  picklist,
  pipe,
  regex,
  safeParse,
  string,
  transform,
} from "valibot";
import type { InferOutput } from "valibot";
import { createLogger } from "../lib/logger";
import { logFeedAttemptCompletion } from "../lib/polling-telemetry";
import { createActivityReader } from "../feed/activity";
import {
  ATTEMPT_RETENTION_DAYS,
  PROBLEM_WINDOW_DAYS,
  createFeedHistory,
  decodeCursor,
  encodeCursor,
} from "../feed/history";
import type { LatestFeedAttempt } from "../feed/history";
import { countEligibleFeeds, createFeedHealth } from "../feed/poll";
import {
  createReadingMetrics,
  isValidTimezone,
  zonedDays,
} from "../feed/reading";
import { createSubscriptionLifecycle } from "../feed/subscriptions";
import type { SubRow } from "../feed/subscriptions";
import { parseOpml } from "../lib/opml";
import { triggerFeedPollingWorkflow } from "./cron";
import type {
  AttemptStatus,
  FeedAttempt,
  FeedAttemptsResponse,
  FeedDetailResponse,
  FeedListItem,
  FeedsResponse,
  ImportResponse,
  OverviewPanelsResponse,
  OverviewResponse,
  ReadingResponse,
  ReadingWindowDays,
  RemoveSubscriptionResponse,
  SyncResponse,
} from "../shared/dashboard-api";
import { READING_WINDOWS } from "../shared/dashboard-api";

import type { Variables } from "../types/context";

const handler = new Hono<{ Bindings: Env; Variables: Variables }>();
handler.route("/app/api/summaries", summaryHandler);
handler.route("/app/api/reader", readerHandler);

const READING_WINDOW_PARAMS = ["7", "14", "30"] as const;

function toAttemptStatus(outcome: string | null): AttemptStatus {
  if (outcome === "new_items" || outcome === "unchanged") {
    return "ok";
  }

  if (outcome === "failed") {
    return "error";
  }

  if (outcome === "not_modified") {
    return "not_modified";
  }

  if (outcome === "rate_limited") {
    return "rate_limited";
  }

  if (outcome === "skipped") {
    return "skipped";
  }

  return "in_progress";
}

function readingWindow(
  value: (typeof READING_WINDOW_PARAMS)[number],
): ReadingWindowDays {
  if (value === "7") {
    return 7;
  }

  if (value === "14") {
    return 14;
  }

  return 30;
}

function toFeedListItem(
  subscription: SubRow,
  latestAttempt?: LatestFeedAttempt,
): FeedListItem {
  return {
    feedId: subscription.feedId,
    subscriptionId: subscription.id,
    title: subscription.title,
    feedUrl: subscription.feedUrl,
    htmlUrl: subscription.htmlUrl,
    folder: subscription.folder,
    status:
      subscription.deactivatedAt !== null
        ? "deactivated"
        : latestAttempt?.outcome === "rate_limited"
          ? "rate_limited"
          : latestAttempt?.outcome === "failed" ||
              subscription.consecutiveErrors > 0
            ? "failing"
            : subscription.lastSuccessfulPollAt === null
              ? "new"
              : "active",
    lastSuccessfulAt: subscription.lastSuccessfulPollAt,
    lastCheckedAt:
      latestAttempt?.startedAt ?? subscription.lastSuccessfulPollAt,
    nextCheckAt: subscription.nextPollAt,
    lastNewItemAt: subscription.lastNewItemDiscoveredAt,
    consecutiveErrors: subscription.consecutiveErrors,
    lastError: subscription.lastError,
    checkIntervalMinutes: subscription.checkIntervalMinutes,
    deactivatedAt: subscription.deactivatedAt,
    deactivatedReason: subscription.deactivationReason,
    legacyUncertain: subscription.pollStateOrigin === "legacy_uncertain",
  };
}

// ---------------------------------------------------------------------------
// GET /app/api/overview — Overview summary totals for the authenticated user
// ---------------------------------------------------------------------------

handler.get("/app/api/overview", async (c) => {
  const userId = c.get("userId");
  const logger = createLogger({ path: "/app/api/overview", userId });

  if (!c.env.DB) {
    return c.json({ error: "database unavailable" }, 503);
  }

  try {
    const activity = createActivityReader(c.env.DB);
    const summary = await activity.overviewSummary(userId);

    const timezone = isValidTimezone(c.env.DISPLAY_TIMEZONE || "UTC")
      ? c.env.DISPLAY_TIMEZONE || "UTC"
      : "UTC";

    const response: OverviewResponse = {
      ...summary,
      timezone,
      generatedAt: Date.now(),
    };

    logger.info("overview summary served", { feedCount: summary.feedCount });

    return c.json(response);
  } catch (error) {
    logger.error(
      "overview summary failed",
      error instanceof Error ? error : { err: String(error) },
    );

    return c.json({ error: "failed to load overview" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /app/api/overview/panels — reading trend, feed health buckets, cycle
// lifecycle, needs-attention list, and the optional Analytics Engine panel
// (which degrades independently and never blocks the core projections).
// ---------------------------------------------------------------------------

handler.get("/app/api/overview/panels", async (c) => {
  const userId = c.get("userId");
  const logger = createLogger({ path: "/app/api/overview/panels", userId });

  if (!c.env.DB) {
    return c.json({ error: "database unavailable" }, 503);
  }

  const timezone = isValidTimezone(c.env.DISPLAY_TIMEZONE || "UTC")
    ? c.env.DISPLAY_TIMEZONE || "UTC"
    : "UTC";

  const activity = createActivityReader(c.env.DB);
  let panels: Awaited<ReturnType<typeof activity.overviewPanels>>;

  try {
    panels = await activity.overviewPanels(userId, Date.now(), timezone);
  } catch (error) {
    logger.error(
      "overview panels failed",
      error instanceof Error ? error : { err: String(error) },
    );

    return c.json({ error: "failed to load overview panels" }, 500);
  }

  // Optional AE projection — isolated so an AE outage or missing
  // credentials degrades this panel alone.
  let analyticsEngine: OverviewPanelsResponse["analyticsEngine"] = {
    status: "unavailable",
  };

  try {
    const cfApiToken = c.env.CF_API_TOKEN;

    const aeEnabled =
      String(c.env.ANALYTICS_ENABLED) !== "false" && !!cfApiToken;

    if (aeEnabled) {
      const { createAnalyticsReader } = await import("../feed/analytics");

      const reader = createAnalyticsReader({
        accountId: c.env.CF_ACCOUNT_ID,
        apiToken: cfApiToken,
        enabled: true,
      });

      // trend30d needs no feed-title map — pass an empty list. The
      // adapter swallows AE failures into empty results, so an empty
      // trend reads as unavailable rather than a real zero.
      const data = await reader.queryAll([]);

      if (data.trend30d.length > 0) {
        analyticsEngine = { status: "ok", trend30d: data.trend30d };
      }
    }
  } catch (error) {
    logger.warn("analytics engine panel degraded", {
      error: error instanceof Error ? error.message : String(error),
    });
    analyticsEngine = { status: "unavailable" };
  }

  const response: OverviewPanelsResponse = {
    ...panels,
    analyticsEngine,
    generatedAt: Date.now(),
  };

  return c.json(response);
});

// ---------------------------------------------------------------------------
// GET /app/api/feeds — subscription workspace rows for the authenticated user
// ---------------------------------------------------------------------------

handler.get("/app/api/feeds", async (c) => {
  const userId = c.get("userId");
  const logger = createLogger({ path: "/app/api/feeds", userId });

  if (!c.env.DB) {
    return c.json({ error: "database unavailable" }, 503);
  }

  try {
    const lifecycle = createSubscriptionLifecycle(c.env.DB, {
      publish: () => {},
    });

    const subscriptions = await lifecycle.list(userId);

    const latestAttempts = await createFeedHistory(c.env.DB).latestAttempts(
      subscriptions.map((subscription) => subscription.feedId),
    );

    const feeds = subscriptions.map((subscription) =>
      toFeedListItem(subscription, latestAttempts.get(subscription.feedId)),
    );

    const folders = [
      ...new Set(
        feeds
          .map((feed) => feed.folder)
          .filter((folder): folder is string => !!folder),
      ),
    ].sort();

    const response: FeedsResponse = {
      feeds,
      folders,
      generatedAt: Date.now(),
    };

    logger.info("feeds list served", { feedCount: feeds.length });

    return c.json(response);
  } catch (error) {
    logger.error(
      "feeds list failed",
      error instanceof Error ? error : { err: String(error) },
    );

    return c.json({ error: "failed to load feeds" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /app/api/feeds/:feedId — current-state detail for one subscription
// ---------------------------------------------------------------------------

handler.get("/app/api/feeds/:feedId", async (c) => {
  const userId = c.get("userId");
  const { feedId } = c.req.param();
  const logger = createLogger({ path: "/app/api/feeds/:feedId", userId });

  if (!c.env.DB) {
    return c.json({ error: "database unavailable" }, 503);
  }

  const lifecycle = createSubscriptionLifecycle(c.env.DB, {
    publish: () => {},
  });

  const subscription = await lifecycle.get(userId, feedId);

  if (!subscription) {
    logger.info("feed detail rejected, not subscribed", { feedId });

    return c.json({ error: "feed not found" }, 404);
  }

  const latest = await createFeedHistory(c.env.DB).latestAttempts([feedId]);
  const row = toFeedListItem(subscription, latest.get(feedId));

  const response: FeedDetailResponse = {
    ...row,
    summaryRules: await coverage(c.env.DB, feedId),
    backloadComplete: subscription.initialBackloadCompletedAt !== null,
  };

  return c.json(response);
});

// ---------------------------------------------------------------------------
// DELETE /app/api/feeds/:feedId — remove the authenticated User's Subscription.
// The shared Feed, Items, and other Users' Subscriptions remain intact.
// ---------------------------------------------------------------------------

const RemoveSubscriptionParams = object({
  feedId: pipe(string(), minLength(1)),
});

handler.delete("/app/api/feeds/:feedId", async (c) => {
  const userId = c.get("userId");
  const parsed = safeParse(RemoveSubscriptionParams, c.req.param());

  if (!parsed.success) {
    return c.json({ error: "invalid feed ID" }, 400);
  }

  const { feedId } = parsed.output;
  const logger = createLogger({ path: "/app/api/feeds/:feedId", userId });

  if (!c.env.DB) {
    return c.json({ error: "database unavailable" }, 503);
  }

  const lifecycle = createSubscriptionLifecycle(c.env.DB, {
    publish: () => {},
  });

  if (!(await lifecycle.get(userId, feedId))) {
    logger.info("feed removal rejected, not subscribed", { feedId });

    return c.json({ error: "feed not found" }, 404);
  }

  await lifecycle.unsubscribe(userId, feedId);
  logger.info("subscription removed", { feedId });

  const response: RemoveSubscriptionResponse = { removed: true };

  return c.json(response);
});

// ---------------------------------------------------------------------------
// POST /app/api/feeds/:feedId/deactivate|reactivate — manual state change
// under the existing polling policy (deactivated feeds are never selected).
// ---------------------------------------------------------------------------

for (const action of ["deactivate", "reactivate"] as const) {
  handler.post(`/app/api/feeds/:feedId/${action}`, async (c) => {
    const userId = c.get("userId");
    const { feedId } = c.req.param();

    const logger = createLogger({
      path: `/app/api/feeds/:feedId/${action}`,
      userId,
    });

    if (!c.env.DB) {
      return c.json({ error: "database unavailable" }, 503);
    }

    const health = createFeedHealth(c.env.DB, Date.now, {
      publish(event) {
        if (event.kind === "feedAttemptCompleted") {
          logFeedAttemptCompletion(event);
        }
      },
    });

    const changed = await health[action](userId, feedId);

    if (!changed) {
      return c.json({ error: "feed not found" }, 404);
    }

    logger.info(`feed ${action}d`, { feedId });

    const lifecycle = createSubscriptionLifecycle(c.env.DB, {
      publish: () => {},
    });

    const updated = await lifecycle.get(userId, feedId);

    if (!updated) {
      return c.json({ error: "feed not found" }, 404);
    }

    const latest = await createFeedHistory(c.env.DB).latestAttempts([feedId]);

    const response: FeedDetailResponse = {
      ...toFeedListItem(updated, latest.get(feedId)),
      summaryRules: await coverage(c.env.DB, feedId),
      backloadComplete: updated.initialBackloadCompletedAt !== null,
    };

    return c.json(response);
  });
}

// ---------------------------------------------------------------------------
// GET /app/api/feeds/:feedId/attempts — paginated polling evidence
// ---------------------------------------------------------------------------

const ATTEMPTS_PAGE_LIMIT = 25;

const ATTEMPTS_PAGE_MAX = 50;

const AttemptsQuery = object({
  limit: optional(
    pipe(
      string(),
      regex(/^\d+$/, "limit must be a positive integer"),
      transform(Number),
      integer("limit must be a positive integer"),
      minValue(1, "limit must be a positive integer"),
    ),
    String(ATTEMPTS_PAGE_LIMIT),
  ),
});

handler.get("/app/api/feeds/:feedId/attempts", async (c) => {
  const userId = c.get("userId");
  const { feedId } = c.req.param();

  const lifecycle = createSubscriptionLifecycle(c.env.DB, {
    publish: () => {},
  });

  const subscription = await lifecycle.get(userId, feedId);

  if (!subscription) {
    return c.json({ error: "feed not found" }, 404);
  }

  const parsedQuery = safeParse(AttemptsQuery, c.req.query());

  if (!parsedQuery.success) {
    return c.json({ error: "limit must be a positive integer" }, 400);
  }

  const limit = Math.min(parsedQuery.output.limit, ATTEMPTS_PAGE_MAX);

  const rawCursor = c.req.query("cursor");
  const cursor = rawCursor ? decodeCursor(rawCursor) : null;

  if (rawCursor && !cursor) {
    return c.json({ error: "invalid cursor" }, 400);
  }

  const history = createFeedHistory(c.env.DB);

  const [{ rows, nextCursor }, streaks, groups, total] = await Promise.all([
    history.listAttempts(feedId, cursor, limit),
    history.streaks(feedId),
    history.problemGroups(feedId, Date.now()),
    history.countAttempts(feedId),
  ]);

  const itemMap = await history.attemptItems(rows.map((row) => row.id));

  const attempts: Array<FeedAttempt> = rows.map((row) => ({
    id: row.id,
    cycleRunId: row.cycleRunId,
    startedAt: row.startedAt,
    finishedAt: row.completedAt,
    durationMs:
      row.completedAt === null ? null : row.completedAt - row.startedAt,
    status: toAttemptStatus(row.outcome),
    httpStatus: row.httpStatus,
    errorKind: row.errorClass,
    errorMessage: row.diagnostic,
    parserState: row.parserStatus,
    itemsAdded: row.newItems,
    items: itemMap.get(row.id) ?? [],
  }));

  const response: FeedAttemptsResponse = {
    attempts,
    nextCursor: nextCursor ? encodeCursor(nextCursor) : null,
    streaks,
    problemGroups: { windowDays: PROBLEM_WINDOW_DAYS, groups },
    historyState:
      total > 0
        ? "ok"
        : subscription.lastSuccessfulPollAt !== null
          ? "legacy"
          : "empty",
    retentionDays: ATTEMPT_RETENTION_DAYS,
    generatedAt: Date.now(),
  };

  return c.json(response);
});

// ---------------------------------------------------------------------------
// GET /app/api/reading?days=7|14|30 — marked-read metrics over whole
// display-timezone days, scoped to the user's current subscriptions.
// ---------------------------------------------------------------------------

const ReadingQuery = object({
  days: optional(picklist(READING_WINDOW_PARAMS), "7"),
});

handler.get("/app/api/reading", async (c) => {
  const userId = c.get("userId");
  const logger = createLogger({ path: "/app/api/reading", userId });

  if (!c.env.DB) {
    return c.json({ error: "database unavailable" }, 503);
  }

  const parsed = safeParse(ReadingQuery, c.req.query());

  if (!parsed.success) {
    return c.json(
      { error: `days must be one of ${READING_WINDOWS.join(", ")}` },
      400,
    );
  }

  const days = readingWindow(parsed.output.days);

  let timezone: string = c.env.DISPLAY_TIMEZONE || "UTC";

  if (!isValidTimezone(timezone)) {
    logger.warn("invalid DISPLAY_TIMEZONE — falling back to UTC", {
      timezone,
    });
    timezone = "UTC";
  }

  const retentionDays = Number.parseInt(c.env.ITEM_RETENTION_DAYS ?? "30", 10);

  try {
    const now = Date.now();
    const window = zonedDays(now, days, timezone);

    const summary = await createReadingMetrics(c.env.DB).summary(
      userId,
      window,
    );

    const lastDate = window.at(-1)?.date ?? window[0].date;

    const response: ReadingResponse = {
      days,
      timezone,
      windowStart: window[0].start,
      windowEnd: window.at(-1)?.end ?? window[0].end,
      markedRead: summary.daily.reduce((sum, d) => sum + d.count, 0),
      daily: summary.daily.map((d) => ({
        ...d,
        partial: d.date === lastDate,
      })),
      byFeed: summary.byFeed,
      subscriptionCount: summary.subscriptionCount,
      starredCount: summary.starredCount,
      retentionDays,
      generatedAt: now,
    };

    logger.info("reading metrics served", {
      days,
      markedRead: response.markedRead,
    });

    return c.json(response);
  } catch (error) {
    logger.error(
      "reading metrics failed",
      error instanceof Error ? error : { err: String(error) },
    );

    return c.json({ error: "failed to load reading metrics" }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /app/api/import — OPML upload; reports imported/duplicates/failed URLs
// ---------------------------------------------------------------------------

handler.post("/app/api/import", async (c) => {
  const userId = c.get("userId");
  const logger = createLogger({ path: "/app/api/import", userId });

  if (!c.env.DB) {
    return c.json({ error: "database unavailable" }, 503);
  }

  const body = await c.req.parseBody();
  const file = body["opml"];

  if (typeof file === "string" || !file || typeof file.text !== "function") {
    return c.json({ error: "an OPML file is required" }, 400);
  }

  const parsedList = parseOpml(await file.text());

  if (parsedList.length === 0) {
    return c.json({ error: "no feeds found in the uploaded file" }, 400);
  }

  const lifecycle = createSubscriptionLifecycle(c.env.DB, {
    publish: () => {},
  });

  let imported = 0;
  let duplicates = 0;
  const errors: Array<string> = [];

  for (const parsed of parsedList) {
    try {
      const result = await lifecycle.subscribe(userId, parsed.feedUrl, {
        title: parsed.title ?? undefined,
        folder: parsed.folder ?? undefined,
        feedTitle: parsed.title ?? undefined,
        feedHtmlUrl: parsed.htmlUrl ?? undefined,
      });

      if (result.created) {
        imported++;
      } else {
        duplicates++;
      }
    } catch (error) {
      logger.error("error importing feed", {
        feedUrl: parsed.feedUrl,
        err: String(error),
      });
      errors.push(parsed.feedUrl);
    }
  }

  logger.info("OPML import complete", {
    imported,
    duplicates,
    errors: errors.length,
  });

  // Kick a poll so newly added feeds populate promptly
  if (imported > 0) {
    c.executionCtx.waitUntil(
      triggerFeedPollingWorkflow(exports.FeedPollingWorkflow),
    );
  }

  const response: ImportResponse = { imported, duplicates, errors };

  return c.json(response);
});

// ---------------------------------------------------------------------------
// POST /app/api/feeds/sync — manual poll trigger; {force:true} bypasses due
// time only (deactivated and unsubscribed feeds stay excluded).
// ---------------------------------------------------------------------------

const SyncBody = object({ force: optional(boolean()) });

handler.post("/app/api/feeds/sync", async (c) => {
  const userId = c.get("userId");
  const logger = createLogger({ path: "/app/api/feeds/sync", userId });

  if (!c.env.DB) {
    return c.json({ error: "database unavailable" }, 503);
  }

  let parsedBody: InferOutput<typeof SyncBody> = {};
  const raw = await c.req.text();

  if (raw.length > 0) {
    try {
      parsedBody = parse(SyncBody, JSON.parse(raw));
    } catch {
      return c.json({ error: "invalid request body" }, 400);
    }
  }

  const force = parsedBody.force === true;

  const eligible = await countEligibleFeeds(c.env.DB, Date.now(), force);

  try {
    const instanceId = await triggerFeedPollingWorkflow(
      exports.FeedPollingWorkflow,
      force ? "forced" : "manual",
    );

    logger.info("manual sync triggered", { force, eligible });

    const response: SyncResponse = {
      triggered: true,
      eligible,
      forced: force,
      instanceId,
    };

    return c.json(response);
  } catch (error) {
    logger.error(
      "manual sync failed",
      error instanceof Error ? error : { err: String(error) },
    );

    return c.json({ error: "failed to start sync" }, 503);
  }
});

export { handler as dashboardHandler };
