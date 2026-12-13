/**
 * Feed polling module — owns all feed-fetch policy.
 *
 * The Workflow provides binding lifetimes and step placement. This module
 * owns Feed selection, Cycle Run reconciliation, HTTP outcomes, parsing,
 * Item storage, Backoff, error tracking, ownership, and health transitions.
 *
 * Observability tools stay in the Workflow adapter. This module publishes
 * domain events through `PollObserver` and has no Powertools imports.
 */
import { parseFeed } from "../lib/feed-parser";
import type { ParsedFeedItem } from "../lib/feed-parser";
import {
  nullish,
  nullable,
  parse,
  number,
  object,
  picklist,
  safeParse,
  string,
} from "valibot";
import type { InferInput } from "valibot";
import { and, asc, eq, isNull, lte, or, sql } from "drizzle-orm";
import { getDb } from "../lib/db";
import { deriveItemId } from "../lib/crypto";
import { extractReadableContent } from "../lib/readability";
import { parseFeedLenient } from "../lib/feed-parser-fallback";
import { completeFeedBody } from "./article-completeness";
import { articleUrl } from "./summaries";
import { readFeedResponse } from "./response-body";
import {
  cycleRuns,
  feedPollAttempts,
  feeds,
  subscriptions,
} from "../db/schema";
import type {
  FeedAttemptErrorClass,
  FeedAttemptOutcome,
  FeedAttemptParserStatus,
} from "../db/schema";

const MAX_CONTENT_BYTES = 50 * 1024;

const optionalUrlSchema = nullish(string());

const TRANSIENT_ERROR_THRESHOLD = 5;

const PERMANENT_ERROR_THRESHOLD = 2;

const MIN_INTERVAL_MINUTES = 30;

const MAX_INTERVAL_MINUTES = 240;

const MAX_TTL_MINUTES = 1440;

const BACKOFF_MULTIPLIER = 2;

const MAX_D1_JSON_PARAMETER_BYTES = 1_500_000;
const MAX_METADATA_FIELD_BYTES = 16 * 1024;
const MAX_ITEM_JSON_ROW_BYTES = Math.min(
  128 * 1024,
  MAX_D1_JSON_PARAMETER_BYTES,
);

class FeedStorageLimitError extends Error {}

const POLL_LEASE_MS = 5 * 60 * 1000;

const PERMANENT_ERROR_STATUSES = new Set([401, 403, 404, 410]);

type ErrorClass = "transient" | "permanent";

export type FeedDeactivationReason =
  | "manual"
  | "automatic_transient"
  | "automatic_permanent"
  | "legacy_unknown";

export type PollStateOrigin =
  | "explicit"
  | "legacy_inferred"
  | "legacy_uncertain";

type ItemCommitRow = {
  id: string;
  feedId: string;
  title: string | null;
  url: string | null;
  content: string;
  author: string | null;
  publishedAt: number;
  fetchedAt: number;
  hostname: string | null;
  requiresRetrieval: boolean;
  alternateFeedBody: string | null;
};

type Candidate = Pick<
  ItemCommitRow,
  "id" | "url" | "hostname" | "requiresRetrieval" | "alternateFeedBody"
>;
type ItemChunk = { itemJson: string; candidates: Array<Candidate> };

export type FeedToCheck = {
  id: string;
  feedUrl: string;
  title: string | null;
  htmlUrl: string | null;
  etag: string | null;
  lastModified: string | null;
  lastSuccessfulPollAt: number | null;
  lastNewItemDiscoveredAt: number | null;
  initialBackloadCompletedAt: number | null;
  nextPollAt: number | null;
  consecutiveErrors: number;
  checkIntervalMinutes: number;
};

export type FeedPollResult =
  | {
      feedId: string;
      feedTitle: string;
      outcome: "new_items";
      newItems: number;
    }
  | {
      feedId: string;
      feedTitle: string;
      outcome: "unchanged";
      newItems: number;
    }
  | { feedId: string; feedTitle: string; outcome: "not_modified" }
  | { feedId: string; feedTitle: string; outcome: "rate_limited" }
  | { feedId: string; feedTitle: string; outcome: "skipped" }
  | {
      feedId: string;
      feedTitle: string;
      outcome: "failed";
      errorClass: FeedAttemptErrorClass;
      error: string;
    };

/** Durable terminal evidence supplied to polling and health-transition observers. */
export type FeedAttemptCompletion = PollAttemptContext & {
  feedId: string;
  outcome: FeedAttemptOutcome;
  newItems: number;
  errorClass: FeedAttemptErrorClass | null;
  httpStatus: number | null;
  parserStatus: FeedAttemptParserStatus | null;
  diagnostic: string | null;
};

type DurableAttemptRow = {
  cycle_run_id: string;
  feed_id: string;
  outcome: FeedAttemptOutcome | null;
  new_items: number;
  error_class: FeedAttemptErrorClass | null;
  diagnostic: string | null;
  ownership_fence: number | null;
};

type CurrentFeedRow = {
  feed_url: string;
  title: string | null;
  html_url: string | null;
  etag: string | null;
  last_modified: string | null;
  last_successful_poll_at: number | null;
  last_new_item_discovered_at: number | null;
  initial_backload_completed_at: number | null;
  next_poll_at: number | null;
  consecutive_errors: number;
  check_interval_minutes: number;
  deactivated_at: number | null;
  poll_owner_attempt_id: string | null;
  poll_lease_expires_at: number | null;
  poll_fence: number;
};

const feedAttemptOutcomeSchema = picklist([
  "new_items",
  "unchanged",
  "not_modified",
  "rate_limited",
  "failed",
  "skipped",
] as const);

const feedAttemptCompletionSchema = object({
  cycleRunId: string(),
  attemptId: string(),
  feedId: string(),
  outcome: feedAttemptOutcomeSchema,
  newItems: number(),
  errorClass: nullable(picklist(["network", "http", "parse"] as const)),
  httpStatus: nullable(number()),
  parserStatus: nullable(
    picklist(["not_attempted", "success", "fallback", "failure"] as const),
  ),
  diagnostic: nullable(string()),
});

const durableAttemptRowSchema = object({
  cycle_run_id: string(),
  feed_id: string(),
  outcome: nullable(feedAttemptOutcomeSchema),
  new_items: number(),
  error_class: nullable(picklist(["network", "http", "parse"] as const)),
  diagnostic: nullable(string()),
  ownership_fence: nullable(number()),
});

const currentFeedRowSchema = object({
  feed_url: string(),
  title: nullable(string()),
  html_url: nullable(string()),
  etag: nullable(string()),
  last_modified: nullable(string()),
  last_successful_poll_at: nullable(number()),
  last_new_item_discovered_at: nullable(number()),
  initial_backload_completed_at: nullable(number()),
  next_poll_at: nullable(number()),
  consecutive_errors: number(),
  check_interval_minutes: number(),
  deactivated_at: nullable(number()),
  poll_owner_attempt_id: nullable(string()),
  poll_lease_expires_at: nullable(number()),
  poll_fence: number(),
});

function feedAttemptCompletion(
  value: unknown,
): FeedAttemptCompletion | undefined {
  try {
    return parse(feedAttemptCompletionSchema, value);
  } catch {
    return undefined;
  }
}

function durableAttemptRow(value: unknown): DurableAttemptRow | undefined {
  try {
    return parse(durableAttemptRowSchema, value);
  } catch {
    return undefined;
  }
}

function currentFeedRow(value: unknown): CurrentFeedRow | undefined {
  try {
    return parse(currentFeedRowSchema, value);
  } catch {
    return undefined;
  }
}

export type PollEvent =
  | ({ kind: "feedAttemptCompleted" } & FeedAttemptCompletion)
  | {
      kind: "feedPolled";
      feedId: string;
      newItems: number;
      durationMs: number;
      parseStatus: "success" | "fallback";
    }
  | { kind: "feedNotModified"; feedId: string; newInterval: number }
  | { kind: "feedRateLimited"; feedId: string; backoffMinutes: number }
  | {
      kind: "feedFetchFailed";
      feedId: string;
      status?: number;
      error: string;
    }
  | { kind: "feedParseFailed"; feedId: string; error: string }
  | { kind: "feedDeactivated"; feedId: string; consecutiveErrors: number };

export interface FeedRequestHeaders {
  [header: string]: string;
}

export interface FeedTransport {
  get(url: string, headers: FeedRequestHeaders): Promise<Response>;
}

export interface PollObserver {
  publish(event: PollEvent): void;
}

export type PollTriggerReason = "scheduled" | "manual" | "forced";

export type PollAttemptContext = {
  cycleRunId: string;
  attemptId: string;
};

export interface FeedPoller {
  poll(feed: FeedToCheck, attempt: PollAttemptContext): Promise<FeedPollResult>;
}

export type PollingCycleSelection = {
  feeds: Array<FeedToCheck>;
  totalActiveFeeds: number;
};

export type PollingCycleSummary = {
  checkedFeeds: number;
  newItems: number;
  failedFeeds: number;
  skippedFeeds: number;
};

export interface PollingCycleManager {
  begin(
    cycleRunId: string,
    triggerReason: PollTriggerReason,
  ): Promise<PollingCycleSelection>;
  complete(
    cycleRunId: string,
    selectedFeeds: number,
    totalActiveFeeds: number,
  ): Promise<PollingCycleSummary>;
}

/** Counts globally eligible subscribed Feeds without starting a Cycle Run. */
export async function countEligibleFeeds(
  dbBinding: D1Database,
  nowMs: number,
  forced: boolean,
): Promise<number> {
  const db = getDb(dbBinding);

  const row = await db
    .select({ count: sql<number>`count(distinct ${feeds.id})` })
    .from(feeds)
    .innerJoin(subscriptions, eq(subscriptions.feedId, feeds.id))
    .where(
      forced
        ? isNull(feeds.deactivatedAt)
        : and(
            isNull(feeds.deactivatedAt),
            or(isNull(feeds.nextPollAt), lte(feeds.nextPollAt, nowMs)),
          ),
    )
    .get();

  return Number(row?.count ?? 0);
}

/** Owns Feed selection and durable Cycle Run reconciliation. */
export function createPollingCycleManager(
  dbBinding: D1Database,
  now: () => number,
): PollingCycleManager {
  const db = getDb(dbBinding);

  return { begin, complete };

  /** Selects eligible Feeds and creates the Cycle Run before polling starts. */
  async function begin(
    cycleRunId: string,
    triggerReason: PollTriggerReason,
  ): Promise<PollingCycleSelection> {
    const startedAt = now();
    const forced = triggerReason === "forced";

    const selectionQuery = db
      .selectDistinct({
        id: feeds.id,
        feedUrl: feeds.feedUrl,
        title: feeds.title,
        htmlUrl: feeds.htmlUrl,
        etag: feeds.etag,
        lastModified: feeds.lastModified,
        lastSuccessfulPollAt: feeds.lastSuccessfulPollAt,
        lastNewItemDiscoveredAt: feeds.lastNewItemDiscoveredAt,
        initialBackloadCompletedAt: feeds.initialBackloadCompletedAt,
        nextPollAt: feeds.nextPollAt,
        consecutiveErrors: feeds.consecutiveErrors,
        checkIntervalMinutes: feeds.checkIntervalMinutes,
      })
      .from(feeds)
      .innerJoin(subscriptions, eq(subscriptions.feedId, feeds.id))
      .where(
        forced
          ? isNull(feeds.deactivatedAt)
          : and(
              isNull(feeds.deactivatedAt),
              or(isNull(feeds.nextPollAt), lte(feeds.nextPollAt, startedAt)),
            ),
      )
      .orderBy(asc(sql`coalesce(${feeds.nextPollAt}, 0)`));

    const [selectedFeeds, activeCount] = await db.batch([
      selectionQuery,
      db
        .select({ count: sql<number>`count(distinct ${feeds.id})` })
        .from(feeds)
        .innerJoin(subscriptions, eq(subscriptions.feedId, feeds.id))
        .where(isNull(feeds.deactivatedAt)),
    ]);

    const totalActiveFeeds = Number(activeCount[0]?.count ?? 0);
    const empty = selectedFeeds.length === 0;

    await db
      .insert(cycleRuns)
      .values({
        id: cycleRunId,
        ranAt: startedAt,
        startedAt,
        completedAt: empty ? startedAt : null,
        triggerReason,
        status: empty ? "completed" : "running",
        outcome: empty ? "empty" : null,
        activeFeeds: totalActiveFeeds,
        dueFeeds: selectedFeeds.length,
        selectedFeeds: selectedFeeds.length,
      })
      .onConflictDoNothing();

    return { feeds: selectedFeeds, totalActiveFeeds };
  }

  /** Reconciles one completed Cycle Run from its durable Feed attempts. */
  async function complete(
    cycleRunId: string,
    selectedFeeds: number,
    totalActiveFeeds: number,
  ): Promise<PollingCycleSummary> {
    const attempts = await db
      .select({
        outcome: feedPollAttempts.outcome,
        newItems: feedPollAttempts.newItems,
      })
      .from(feedPollAttempts)
      .where(eq(feedPollAttempts.cycleRunId, cycleRunId));

    const terminalAttempts = attempts.filter(
      (attempt) => attempt.outcome !== null && attempt.outcome !== undefined,
    );

    if (
      attempts.length !== selectedFeeds ||
      terminalAttempts.length !== selectedFeeds
    ) {
      throw new Error(`Cycle Run ${cycleRunId} has incomplete Feed attempts`);
    }

    const skippedFeeds = terminalAttempts.filter(
      (attempt) => attempt.outcome === "skipped",
    ).length;

    const checkedFeeds = terminalAttempts.length - skippedFeeds;

    const failedFeeds = terminalAttempts.filter(
      (attempt) => attempt.outcome === "failed",
    ).length;

    const newItems = terminalAttempts.reduce(
      (sum, attempt) => sum + attempt.newItems,
      0,
    );

    await db
      .update(cycleRuns)
      .set({
        completedAt: now(),
        status: "completed",
        outcome: "completed",
        activeFeeds: totalActiveFeeds,
        dueFeeds: selectedFeeds,
        selectedFeeds,
        checkedFeeds,
        newItems,
        failedFeeds,
        skippedFeeds,
      })
      .where(
        and(eq(cycleRuns.id, cycleRunId), eq(cycleRuns.status, "running")),
      );

    return { checkedFeeds, newItems, failedFeeds, skippedFeeds };
  }
}

export interface FeedHealth {
  deactivate(userId: string, feedId: string): Promise<boolean>;
  reactivate(userId: string, feedId: string): Promise<boolean>;
}

/** Owns authorized manual Feed health transitions and polling cancellation. */
export function createFeedHealth(
  dbBinding: D1Database,
  now: () => number,
  observe?: PollObserver,
): FeedHealth {
  return { deactivate, reactivate };

  /** Pauses a subscribed Feed and cancels work that could overwrite that decision. */
  async function deactivate(userId: string, feedId: string): Promise<boolean> {
    const changedAt = now();

    const results = await dbBinding.batch([
      cancelOwnedAttempt(
        userId,
        feedId,
        changedAt,
        "Feed manually deactivated",
      ),
      dbBinding
        .prepare(
          `UPDATE feeds
              SET deactivated_at = ?, deactivation_reason = 'manual',
                  poll_owner_attempt_id = NULL, poll_lease_expires_at = NULL,
                  poll_fence = poll_fence + 1
            WHERE id = ? AND EXISTS (
              SELECT 1 FROM subscriptions
               WHERE user_id = ? AND feed_id = feeds.id
            )`,
        )
        .bind(changedAt, feedId, userId),
    ]);

    reportCancellation(results);

    return (results[1].meta.changes ?? 0) > 0;
  }

  /** Restores a subscribed Feed to immediate eligibility and initial Backoff. */
  async function reactivate(userId: string, feedId: string): Promise<boolean> {
    const changedAt = now();

    const results = await dbBinding.batch([
      cancelOwnedAttempt(
        userId,
        feedId,
        changedAt,
        "Feed manually reactivated",
      ),
      dbBinding
        .prepare(
          `UPDATE feeds
              SET deactivated_at = NULL, deactivation_reason = NULL,
                  consecutive_errors = 0, last_error = NULL,
                  check_interval_minutes = ?, next_poll_at = NULL,
                  poll_owner_attempt_id = NULL, poll_lease_expires_at = NULL,
                  poll_fence = poll_fence + 1
            WHERE id = ? AND EXISTS (
              SELECT 1 FROM subscriptions
               WHERE user_id = ? AND feed_id = feeds.id
            )`,
        )
        .bind(MIN_INTERVAL_MINUTES, feedId, userId),
    ]);

    reportCancellation(results);

    return (results[1].meta.changes ?? 0) > 0;
  }

  /** Reports only the attempt this transition durably cancelled, independently of delivery. */
  function reportCancellation(results: Array<D1Result>): void {
    const cancelled = feedAttemptCompletion(results[0]?.results[0]);

    if (!cancelled) {
      return;
    }

    try {
      observe?.publish({ kind: "feedAttemptCompleted", ...cancelled });
    } catch {
      // Telemetry cannot undo or replay an authorized health transition.
    }
  }

  /** Completes an authorized transition's in-flight attempt before revoking ownership. */
  function cancelOwnedAttempt(
    userId: string,
    feedId: string,
    completedAt: number,
    diagnostic: string,
  ): D1PreparedStatement {
    return dbBinding
      .prepare(
        `UPDATE feed_poll_attempts
            SET completed_at = ?, outcome = 'skipped',
                parser_status = 'not_attempted', diagnostic = ?
          WHERE id = (
            SELECT poll_owner_attempt_id FROM feeds
             WHERE id = ? AND EXISTS (
               SELECT 1 FROM subscriptions
                WHERE user_id = ? AND feed_id = feeds.id
             )
          ) AND outcome IS NULL
          RETURNING cycle_run_id AS cycleRunId, id AS attemptId,
                    feed_id AS feedId, outcome, new_items AS newItems,
                    error_class AS errorClass, http_status AS httpStatus,
                    parser_status AS parserStatus, diagnostic`,
      )
      .bind(completedAt, diagnostic, feedId, userId);
  }
}

// Returns a poller that fetches and stores one feed at a time.
// Dependencies (D1, HTTP transport, observer, clock) are provided
// at creation and shared across all calls to `poll()`.

export function createFeedPoller(
  dbBinding: D1Database,
  transport: FeedTransport,
  observe: PollObserver,
  now: () => number,
): FeedPoller {
  const d = getDb(dbBinding);

  return { poll };

  async function poll(
    selectedFeed: FeedToCheck,
    attempt: PollAttemptContext,
  ): Promise<FeedPollResult> {
    const start = now();
    let feed = selectedFeed;
    let feedTitle = feed.title ?? feed.feedUrl;

    // Persist progress and claim the Feed in one D1 transaction. Terminate an
    // expired predecessor before changing the owner, but not a lease renewal
    // by another runtime of the same logical attempt. The fence is stable for
    // retries of this logical attempt and increases for a new owner.
    const leaseExpiresAt = start + POLL_LEASE_MS;

    const claimResults = await dbBinding.batch([
      dbBinding
        .prepare(
          `INSERT INTO feed_poll_attempts
            (id, cycle_run_id, feed_id, started_at, new_items)
           VALUES (?, ?, ?, ?, 0)
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(attempt.attemptId, attempt.cycleRunId, feed.id, start),
      dbBinding
        .prepare(
          `UPDATE feed_poll_attempts
              SET completed_at = ?, outcome = 'skipped',
                  parser_status = 'not_attempted',
                  diagnostic = 'Feed lease claimed by another Cycle Run'
            WHERE id = (
              SELECT poll_owner_attempt_id FROM feeds
               WHERE id = ? AND poll_owner_attempt_id <> ?
                 AND deactivated_at IS NULL AND poll_lease_expires_at <= ?
                 AND EXISTS (
                   SELECT 1 FROM feed_poll_attempts contender
                    WHERE contender.id = ? AND contender.cycle_run_id = ?
                      AND contender.feed_id = feeds.id
                      AND contender.outcome IS NULL
                      AND contender.ownership_fence IS NULL
                 )
            ) AND outcome IS NULL
            RETURNING cycle_run_id AS cycleRunId, id AS attemptId,
                      feed_id AS feedId, outcome, new_items AS newItems,
                      error_class AS errorClass, http_status AS httpStatus,
                      parser_status AS parserStatus, diagnostic`,
        )
        .bind(
          start,
          feed.id,
          attempt.attemptId,
          start,
          attempt.attemptId,
          attempt.cycleRunId,
        ),
      dbBinding
        .prepare(
          `UPDATE feeds
              SET poll_owner_attempt_id = ?, poll_lease_expires_at = ?,
                  poll_fence = poll_fence + 1
            WHERE id = ? AND deactivated_at IS NULL
              AND EXISTS (
                SELECT 1 FROM feed_poll_attempts
                 WHERE id = ? AND cycle_run_id = ? AND feed_id = ?
                   AND outcome IS NULL AND ownership_fence IS NULL
              )
              AND (
                poll_owner_attempt_id IS NULL OR poll_lease_expires_at <= ?
                OR EXISTS (
                  SELECT 1 FROM feed_poll_attempts owner
                   WHERE owner.id = poll_owner_attempt_id
                     AND owner.outcome IS NOT NULL
                )
              )`,
        )
        .bind(
          attempt.attemptId,
          leaseExpiresAt,
          feed.id,
          attempt.attemptId,
          attempt.cycleRunId,
          feed.id,
          start,
        ),
      dbBinding
        .prepare(
          `UPDATE feed_poll_attempts
              SET ownership_fence = (
                SELECT poll_fence FROM feeds WHERE id = feed_id
              )
            WHERE id = ?
              AND EXISTS (
                SELECT 1 FROM feeds
                 WHERE id = feed_id AND poll_owner_attempt_id = ?
              )`,
        )
        .bind(attempt.attemptId, attempt.attemptId),
      dbBinding
        .prepare(
          `UPDATE feeds
              SET poll_lease_expires_at = ?, poll_fence = poll_fence + 1
            WHERE id = ? AND poll_owner_attempt_id = ?
              AND poll_lease_expires_at <= ?
              AND poll_fence = (
                SELECT ownership_fence FROM feed_poll_attempts WHERE id = ?
              )
              AND EXISTS (
                SELECT 1 FROM feed_poll_attempts
                 WHERE id = ? AND cycle_run_id = ? AND feed_id = ?
                   AND outcome IS NULL
              )`,
        )
        .bind(
          leaseExpiresAt,
          feed.id,
          attempt.attemptId,
          start,
          attempt.attemptId,
          attempt.attemptId,
          attempt.cycleRunId,
          feed.id,
        ),
      dbBinding
        .prepare(
          `UPDATE feed_poll_attempts
              SET ownership_fence = (
                SELECT poll_fence FROM feeds WHERE id = feed_id
              )
            WHERE id = ?
              AND EXISTS (
                SELECT 1 FROM feeds
                 WHERE id = feed_id AND poll_owner_attempt_id = ?
              )`,
        )
        .bind(attempt.attemptId, attempt.attemptId),
      dbBinding
        .prepare(
          `UPDATE feeds
              SET poll_owner_attempt_id = ?, poll_lease_expires_at = ?
            WHERE id = ? AND deactivated_at IS NULL
              AND poll_owner_attempt_id = ? AND poll_lease_expires_at > ?
              AND poll_fence = (
                SELECT ownership_fence FROM feed_poll_attempts WHERE id = ?
              )
              AND EXISTS (
                SELECT 1 FROM feed_poll_attempts
                 WHERE id = ? AND cycle_run_id = ? AND feed_id = ?
                   AND outcome IS NULL
              )`,
        )
        .bind(
          attempt.attemptId,
          leaseExpiresAt,
          feed.id,
          attempt.attemptId,
          start,
          attempt.attemptId,
          attempt.attemptId,
          attempt.cycleRunId,
          feed.id,
        ),
      dbBinding
        .prepare(
          `SELECT cycle_run_id, feed_id, outcome, new_items, error_class,
                  diagnostic, ownership_fence
             FROM feed_poll_attempts WHERE id = ?`,
        )
        .bind(attempt.attemptId),
      dbBinding
        .prepare(
          `SELECT feed_url, title, html_url, etag, last_modified,
                  last_successful_poll_at, last_new_item_discovered_at,
                  initial_backload_completed_at, next_poll_at,
                  consecutive_errors, check_interval_minutes,
                  deactivated_at, poll_owner_attempt_id,
                  poll_lease_expires_at, poll_fence
             FROM feeds WHERE id = ?`,
        )
        .bind(feed.id),
    ]);

    const displaced = feedAttemptCompletion(claimResults[1]?.results[0]);

    if (displaced) {
      publish({ kind: "feedAttemptCompleted", ...displaced });
    }

    const durableAttempt = durableAttemptRow(claimResults[7]?.results[0]);
    const currentFeed = currentFeedRow(claimResults[8]?.results[0]);

    if (
      durableAttempt?.cycle_run_id !== attempt.cycleRunId ||
      durableAttempt.feed_id !== feed.id
    ) {
      throw new Error(
        `Logical attempt ${attempt.attemptId} has conflicting identity`,
      );
    }

    if (
      durableAttempt.outcome !== null &&
      durableAttempt.outcome !== undefined
    ) {
      return resultFromAttempt(feed.id, feedTitle, {
        outcome: durableAttempt.outcome,
        newItems: durableAttempt.new_items,
        errorClass: durableAttempt.error_class,
        diagnostic: durableAttempt.diagnostic,
      });
    }

    const ownershipFence = durableAttempt.ownership_fence;

    if (
      ownershipFence === null ||
      ownershipFence === undefined ||
      currentFeed?.poll_owner_attempt_id !== attempt.attemptId ||
      currentFeed.poll_fence !== ownershipFence
    ) {
      const won = await skipAttempt(
        attempt.attemptId,
        currentFeed?.deactivated_at !== null &&
          currentFeed?.deactivated_at !== undefined
          ? "Feed became ineligible after selection"
          : "Feed is owned by another Cycle Run",
      );

      return loadResult(attempt, feed.id, feedTitle, won);
    }

    // Selection can wait behind another Cycle Run. Once this attempt owns the
    // Feed, policy calculations must use the latest committed Feed state.
    feed = {
      id: feed.id,
      feedUrl: currentFeed.feed_url,
      title: currentFeed.title,
      htmlUrl: currentFeed.html_url,
      etag: currentFeed.etag,
      lastModified: currentFeed.last_modified,
      lastSuccessfulPollAt: currentFeed.last_successful_poll_at,
      lastNewItemDiscoveredAt: currentFeed.last_new_item_discovered_at,
      initialBackloadCompletedAt: currentFeed.initial_backload_completed_at,
      nextPollAt: currentFeed.next_poll_at,
      consecutiveErrors: currentFeed.consecutive_errors,
      checkIntervalMinutes: currentFeed.check_interval_minutes,
    };
    feedTitle = feed.title ?? feed.feedUrl;

    const headers: FeedRequestHeaders = {
      "User-Agent": "my-greader/1.0 (+https://github.com)",
      Accept:
        "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
    };

    if (feed.etag) {
      headers["If-None-Match"] = feed.etag;
    }

    if (feed.lastModified) {
      headers["If-Modified-Since"] = feed.lastModified;
    }

    let response: Response;

    try {
      response = await transport.get(feed.feedUrl, headers);
    } catch (error) {
      const errorMessage = safeDiagnostic(
        error instanceof Error ? error.message : String(error),
      );

      const won = await commitFailure(feed, attempt.attemptId, ownershipFence, {
        diagnostic: errorMessage,
        healthClass: "transient",
        errorClass: "network",
        httpStatus: null,
        parserStatus: "not_attempted",
      });

      const result = await loadResult(attempt, feed.id, feedTitle, won);

      if (won && result.outcome === "failed") {
        publish({
          kind: "feedFetchFailed",
          feedId: feed.id,
          error: result.error,
        });
      }

      return result;
    }

    if (response.status === 304) {
      const newInterval = Math.max(
        feed.checkIntervalMinutes,
        Math.min(
          feed.checkIntervalMinutes * BACKOFF_MULTIPLIER,
          MAX_INTERVAL_MINUTES,
        ),
      );

      const completedAt = now();

      const commitResults = await dbBinding.batch([
        dbBinding
          .prepare(
            `UPDATE feeds
                SET last_successful_poll_at = ?, check_interval_minutes = ?,
                    next_poll_at = ?, consecutive_errors = 0, last_error = NULL
              WHERE id = ? AND poll_owner_attempt_id = ? AND poll_fence = ?
                AND poll_lease_expires_at > ?
                AND EXISTS (
                  SELECT 1 FROM feed_poll_attempts
                   WHERE id = ? AND outcome IS NULL AND ownership_fence = ?
                )`,
          )
          .bind(
            completedAt,
            newInterval,
            completedAt + newInterval * 60_000,
            feed.id,
            attempt.attemptId,
            ownershipFence,
            completedAt,
            attempt.attemptId,
            ownershipFence,
          ),
        terminalAttemptStatement(
          attempt.attemptId,
          ownershipFence,
          completedAt,
          {
            outcome: "not_modified",
            httpStatus: 304,
            parserStatus: "not_attempted",
          },
        ),
      ]);

      const won = didCommitTerminalAttempt(commitResults);
      const result = await loadResult(attempt, feed.id, feedTitle, won);

      if (won && result.outcome === "not_modified") {
        publish({
          kind: "feedNotModified",
          feedId: feed.id,
          newInterval,
        });
      }

      return result;
    }

    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After");

      let backoffMinutes = Math.min(
        feed.checkIntervalMinutes * BACKOFF_MULTIPLIER,
        MAX_INTERVAL_MINUTES,
      );

      if (retryAfter) {
        const seconds = Number.parseInt(retryAfter, 10);

        if (!Number.isNaN(seconds)) {
          backoffMinutes = Math.max(Math.ceil(seconds / 60), backoffMinutes);
        } else {
          const retryMs = new Date(retryAfter).getTime();

          if (!Number.isNaN(retryMs)) {
            backoffMinutes = Math.max(
              Math.ceil((retryMs - now()) / 60_000),
              backoffMinutes,
            );
          }
        }
      }

      const errorMessage = "HTTP 429 (rate limited)";
      const completedAt = now();

      const commitResults = await dbBinding.batch([
        dbBinding
          .prepare(
            `UPDATE feeds
                SET check_interval_minutes = ?, last_error = ?, next_poll_at = ?
              WHERE id = ? AND poll_owner_attempt_id = ? AND poll_fence = ?
                AND poll_lease_expires_at > ?
                AND EXISTS (
                  SELECT 1 FROM feed_poll_attempts
                   WHERE id = ? AND outcome IS NULL AND ownership_fence = ?
                )`,
          )
          .bind(
            backoffMinutes,
            errorMessage,
            completedAt + backoffMinutes * 60_000,
            feed.id,
            attempt.attemptId,
            ownershipFence,
            completedAt,
            attempt.attemptId,
            ownershipFence,
          ),
        terminalAttemptStatement(
          attempt.attemptId,
          ownershipFence,
          completedAt,
          {
            outcome: "rate_limited",
            httpStatus: 429,
            parserStatus: "not_attempted",
            diagnostic: errorMessage,
          },
        ),
      ]);

      const won = didCommitTerminalAttempt(commitResults);
      const result = await loadResult(attempt, feed.id, feedTitle, won);

      if (won && result.outcome === "rate_limited") {
        publish({
          kind: "feedRateLimited",
          feedId: feed.id,
          backoffMinutes,
        });
      }

      return result;
    }

    if (!response.ok) {
      const isPermanent = PERMANENT_ERROR_STATUSES.has(response.status);
      const errorClass: ErrorClass = isPermanent ? "permanent" : "transient";

      const mediaType = response.headers
        .get("Content-Type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase();

      const htmlEvidence =
        mediaType === "text/html" || mediaType === "application/xhtml+xml";

      const errorMessage = `HTTP ${response.status}${isPermanent ? " (permanent)" : ""}${htmlEvidence ? ": HTML response instead of Feed content" : ""}`;

      const won = await commitFailure(feed, attempt.attemptId, ownershipFence, {
        diagnostic: errorMessage,
        healthClass: errorClass,
        errorClass: "http",
        httpStatus: response.status,
        parserStatus: "not_attempted",
      });

      const result = await loadResult(attempt, feed.id, feedTitle, won);

      if (won && result.outcome === "failed") {
        publish({
          kind: "feedFetchFailed",
          feedId: feed.id,
          status: response.status,
          error: result.error,
        });
      }

      return result;
    }

    let xml: string;

    try {
      xml = await readFeedResponse(response);
    } catch (error) {
      const errorMessage = safeDiagnostic(
        error instanceof Error ? error.message : String(error),
      );

      const won = await commitFailure(feed, attempt.attemptId, ownershipFence, {
        diagnostic: errorMessage,
        healthClass: "transient",
        errorClass: "network",
        httpStatus: response.status,
        parserStatus: "not_attempted",
      });

      const result = await loadResult(attempt, feed.id, feedTitle, won);

      if (won && result.outcome === "failed") {
        publish({
          kind: "feedFetchFailed",
          feedId: feed.id,
          status: response.status,
          error: result.error,
        });
      }

      return result;
    }

    let parsed;
    let parseStatus: "success" | "fallback" = "success";

    const htmlDocument = isHtmlDocument(xml);

    try {
      if (htmlDocument) {
        throw new Error(
          `HTTP ${response.status}: HTML document instead of RSS or Atom`,
        );
      }

      parsed = parseFeed(xml);
    } catch (error) {
      const parserError = safeDiagnostic(
        error instanceof Error ? error.message : String(error),
      );

      const fallback = htmlDocument ? null : parseFeedLenient(xml);

      if (fallback && fallback.items.length > 0) {
        parsed = fallback;
        parseStatus = "fallback";
      } else {
        const won = await commitFailure(
          feed,
          attempt.attemptId,
          ownershipFence,
          {
            diagnostic: parserError,
            healthClass: "transient",
            errorClass: "parse",
            httpStatus: response.status,
            parserStatus: "failure",
          },
        );

        const result = await loadResult(attempt, feed.id, feedTitle, won);

        if (won && result.outcome === "failed") {
          publish({
            kind: "feedParseFailed",
            feedId: feed.id,
            error: result.error,
          });
        }

        return result;
      }
    }

    const time = now();
    const documentBaseUrl = resolveDocumentBaseUrl(xml, feed.feedUrl);
    const title = parsed.title ?? null;
    const htmlUrl = resolveUrl(parsed.link, documentBaseUrl);
    const etag = response.headers.get("ETag");
    const lastModified = response.headers.get("Last-Modified");
    let itemChunks: Array<ItemChunk>;

    try {
      checkMetadataField("Feed title", title);
      checkMetadataField("Feed home page URL", htmlUrl);
      checkMetadataField("Feed ETag", etag);
      checkMetadataField("Feed Last-Modified", lastModified);
      itemChunks = await prepareItemChunks(
        parsed.items,
        feed,
        documentBaseUrl,
        time,
      );
    } catch (error) {
      if (!(error instanceof FeedStorageLimitError)) {
        throw error;
      }

      const won = await commitFailure(feed, attempt.attemptId, ownershipFence, {
        diagnostic: error.message,
        healthClass: "transient",
        errorClass: "parse",
        httpStatus: response.status,
        parserStatus: parseStatus,
      });

      return loadResult(attempt, feed.id, feedTitle, won);
    }

    const feedTtlMinutes = parsed.ttl
      ? Math.min(Math.round(Number(parsed.ttl)), MAX_TTL_MINUTES)
      : 0;

    const newItemsInterval = Math.max(MIN_INTERVAL_MINUTES, feedTtlMinutes);

    const unchangedInterval = Math.max(
      Math.min(
        feed.checkIntervalMinutes * BACKOFF_MULTIPLIER,
        MAX_INTERVAL_MINUTES,
      ),
      feedTtlMinutes,
    );

    const completedAt = now();
    const commitStatements = itemChunks.map(({ itemJson }) =>
      dbBinding
        .prepare(
          `INSERT INTO items
            (id, feed_id, title, url, content, author, published_at, fetched_at,
             first_ingestion_attempt_id)
           SELECT json_extract(value, '$.id'),
                  json_extract(value, '$.feedId'),
                  json_extract(value, '$.title'),
                  json_extract(value, '$.url'),
                  json_extract(value, '$.content'),
                  json_extract(value, '$.author'),
                  json_extract(value, '$.publishedAt'),
                  json_extract(value, '$.fetchedAt'),
                  ?
             FROM json_each(?)
            WHERE EXISTS (
              SELECT 1
                FROM feed_poll_attempts owned_attempt
                JOIN feeds owned_feed ON owned_feed.id = owned_attempt.feed_id
               WHERE owned_attempt.id = ? AND owned_attempt.outcome IS NULL
                 AND owned_attempt.ownership_fence = ?
                 AND owned_feed.poll_owner_attempt_id = owned_attempt.id
                 AND owned_feed.poll_fence = ?
                 AND owned_feed.poll_lease_expires_at > ?
            )
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(
          attempt.attemptId,
          itemJson,
          attempt.attemptId,
          ownershipFence,
          ownershipFence,
          completedAt,
        ),
    );

    // Match only the winning URL for each newly inserted ID. A duplicate
    // GUID can point at another domain, including within a single response.
    for (const { candidates } of itemChunks) {
      if (!candidates.length) {
        continue;
      }
      commitStatements.push(
        dbBinding
          .prepare(
            `INSERT INTO item_summaries (item_id, hostname, requires_retrieval, alternate_feed_body, created_at)
            SELECT i.id, r.hostname, json_extract(j.value, '$.requiresRetrieval'),
                   json_extract(j.value, '$.alternateFeedBody'), i.fetched_at
              FROM summary_settings g
              CROSS JOIN json_each(?) j
              JOIN summary_rules r ON r.hostname = json_extract(j.value, '$.hostname')
              JOIN items i ON i.id = json_extract(j.value, '$.id')
                          AND i.url = json_extract(j.value, '$.url')
              JOIN feed_poll_attempts a ON a.id = i.first_ingestion_attempt_id
             WHERE g.id = 1 AND g.enabled = 1 AND r.enabled = 1
               AND a.id = ? AND a.outcome IS NULL
            ON CONFLICT(item_id) DO NOTHING`,
          )
          .bind(JSON.stringify(candidates), attempt.attemptId),
      );
    }

    commitStatements.push(
      dbBinding
        .prepare(
          `UPDATE feeds
              SET last_successful_poll_at = ?,
                  initial_backload_completed_at = coalesce(initial_backload_completed_at, ?),
                  consecutive_errors = 0,
                  last_error = NULL,
                  check_interval_minutes = CASE WHEN EXISTS (
                    SELECT 1 FROM items WHERE first_ingestion_attempt_id = ?
                  ) THEN ? ELSE ? END,
                  last_new_item_discovered_at = CASE WHEN EXISTS (
                    SELECT 1 FROM items WHERE first_ingestion_attempt_id = ?
                  ) THEN ? ELSE last_new_item_discovered_at END,
                  next_poll_at = ? + 60000 * CASE WHEN EXISTS (
                    SELECT 1 FROM items WHERE first_ingestion_attempt_id = ?
                  ) THEN ? ELSE ? END,
                  title = coalesce(title, ?),
                  html_url = coalesce(html_url, ?),
                  etag = coalesce(?, etag),
                  last_modified = coalesce(?, last_modified)
            WHERE id = ? AND poll_owner_attempt_id = ? AND poll_fence = ?
              AND poll_lease_expires_at > ?
              AND EXISTS (
                SELECT 1 FROM feed_poll_attempts
                 WHERE id = ? AND outcome IS NULL AND ownership_fence = ?
              )`,
        )
        .bind(
          completedAt,
          completedAt,
          attempt.attemptId,
          newItemsInterval,
          unchangedInterval,
          attempt.attemptId,
          completedAt,
          completedAt,
          attempt.attemptId,
          newItemsInterval,
          unchangedInterval,
          title,
          htmlUrl,
          etag,
          lastModified,
          feed.id,
          attempt.attemptId,
          ownershipFence,
          completedAt,
          attempt.attemptId,
          ownershipFence,
        ),
      dbBinding
        .prepare(
          `UPDATE feed_poll_attempts
              SET completed_at = ?,
                  outcome = CASE WHEN EXISTS (
                    SELECT 1 FROM items WHERE first_ingestion_attempt_id = ?
                  ) THEN 'new_items' ELSE 'unchanged' END,
                  new_items = (
                    SELECT count(*) FROM items
                     WHERE first_ingestion_attempt_id = ?
                  ),
                  http_status = ?, parser_status = ?
            WHERE id = ? AND outcome IS NULL AND ownership_fence = ?
              AND EXISTS (
                SELECT 1 FROM feeds
                 WHERE id = feed_id AND poll_owner_attempt_id = ?
                   AND poll_fence = ? AND poll_lease_expires_at > ?
              )`,
        )
        .bind(
          completedAt,
          attempt.attemptId,
          attempt.attemptId,
          response.status,
          parseStatus,
          attempt.attemptId,
          ownershipFence,
          attempt.attemptId,
          ownershipFence,
          completedAt,
        ),
    );
    const commitResults = await dbBinding.batch(commitStatements);
    const won = didCommitTerminalAttempt(commitResults);

    const result = await loadResult(attempt, feed.id, feedTitle, won);

    if (
      won &&
      (result.outcome === "new_items" || result.outcome === "unchanged")
    ) {
      publish({
        kind: "feedPolled",
        feedId: feed.id,
        newItems: result.newItems,
        durationMs: now() - start,
        parseStatus,
      });
    }

    return result;
  }

  /** Records a selected Feed that this attempt cannot poll. */
  async function skipAttempt(
    attemptId: string,
    diagnostic: string,
  ): Promise<boolean> {
    const result = await dbBinding
      .prepare(
        `UPDATE feed_poll_attempts
            SET completed_at = ?, outcome = 'skipped',
                parser_status = 'not_attempted', diagnostic = ?
          WHERE id = ? AND outcome IS NULL AND ownership_fence IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM feeds
               WHERE poll_owner_attempt_id = feed_poll_attempts.id
            )`,
      )
      .bind(now(), diagnostic, attemptId)
      .run();

    return result.meta.changes > 0;
  }

  /** Reads the terminal result after a commit, including after an ambiguous response. */
  async function loadAttempt(attemptId: string): Promise<{
    outcome: FeedAttemptOutcome;
    newItems: number;
    errorClass: FeedAttemptErrorClass | null;
    httpStatus: number | null;
    parserStatus: FeedAttemptParserStatus | null;
    diagnostic: string | null;
  }> {
    const rows = await d
      .select({
        outcome: feedPollAttempts.outcome,
        newItems: feedPollAttempts.newItems,
        errorClass: feedPollAttempts.errorClass,
        httpStatus: feedPollAttempts.httpStatus,
        parserStatus: feedPollAttempts.parserStatus,
        diagnostic: feedPollAttempts.diagnostic,
      })
      .from(feedPollAttempts)
      .where(eq(feedPollAttempts.id, attemptId));

    if (rows[0]?.outcome === null || rows[0]?.outcome === undefined) {
      throw new Error(
        `Logical attempt ${attemptId} did not complete because it lost ownership`,
      );
    }

    return { ...rows[0], outcome: rows[0].outcome };
  }

  /** Reports terminal evidence only from the runtime that committed the outcome. */
  async function loadResult(
    attempt: PollAttemptContext,
    feedId: string,
    feedTitle: string,
    won: boolean,
  ): Promise<FeedPollResult> {
    const committed = await loadAttempt(attempt.attemptId);

    if (won) {
      publish({
        kind: "feedAttemptCompleted",
        ...attempt,
        feedId,
        ...committed,
      });
    }

    return resultFromAttempt(feedId, feedTitle, committed);
  }

  /** Commits Feed error health and its failed attempt in one D1 transaction. */
  async function commitFailure(
    feed: FeedToCheck,
    attemptId: string,
    ownershipFence: number,
    failure: {
      diagnostic: string;
      healthClass: ErrorClass;
      errorClass: FeedAttemptErrorClass;
      httpStatus: number | null;
      parserStatus: FeedAttemptParserStatus;
    },
  ): Promise<boolean> {
    const threshold =
      failure.healthClass === "permanent"
        ? PERMANENT_ERROR_THRESHOLD
        : TRANSIENT_ERROR_THRESHOLD;

    const nextErrorCount = feed.consecutiveErrors + 1;
    const completedAt = now();

    const commitResults = await dbBinding.batch([
      dbBinding
        .prepare(
          `UPDATE feeds
              SET consecutive_errors = ?, last_error = ?, next_poll_at = ?,
                  deactivated_at = CASE WHEN ? >= ? THEN ? ELSE deactivated_at END,
                  deactivation_reason = CASE WHEN ? >= ? THEN ? ELSE deactivation_reason END
            WHERE id = ? AND poll_owner_attempt_id = ? AND poll_fence = ?
              AND poll_lease_expires_at > ?
              AND EXISTS (
                SELECT 1 FROM feed_poll_attempts
                 WHERE id = ? AND outcome IS NULL AND ownership_fence = ?
              )`,
        )
        .bind(
          nextErrorCount,
          failure.diagnostic,
          completedAt + feed.checkIntervalMinutes * 60_000,
          nextErrorCount,
          threshold,
          completedAt,
          nextErrorCount,
          threshold,
          failure.healthClass === "permanent"
            ? "automatic_permanent"
            : "automatic_transient",
          feed.id,
          attemptId,
          ownershipFence,
          completedAt,
          attemptId,
          ownershipFence,
        ),
      terminalAttemptStatement(attemptId, ownershipFence, completedAt, {
        outcome: "failed",
        errorClass: failure.errorClass,
        httpStatus: failure.httpStatus,
        parserStatus: failure.parserStatus,
        diagnostic: failure.diagnostic,
      }),
    ]);

    const won = didCommitTerminalAttempt(commitResults);

    if (won && nextErrorCount >= threshold) {
      publish({
        kind: "feedDeactivated",
        feedId: feed.id,
        consecutiveErrors: nextErrorCount,
      });
    }

    return won;
  }

  /** Creates the guarded terminal write shared by non-ingestion outcomes. */
  function terminalAttemptStatement(
    attemptId: string,
    ownershipFence: number,
    completedAt: number,
    values: {
      outcome: "not_modified" | "rate_limited" | "failed";
      errorClass?: FeedAttemptErrorClass;
      httpStatus?: number | null;
      parserStatus: FeedAttemptParserStatus;
      diagnostic?: string;
    },
  ): D1PreparedStatement {
    return dbBinding
      .prepare(
        `UPDATE feed_poll_attempts
            SET completed_at = ?, outcome = ?, error_class = ?, http_status = ?,
                parser_status = ?, diagnostic = ?
          WHERE id = ? AND outcome IS NULL AND ownership_fence = ?
            AND EXISTS (
              SELECT 1 FROM feeds
               WHERE id = feed_id AND poll_owner_attempt_id = ?
                 AND poll_fence = ? AND poll_lease_expires_at > ?
            )`,
      )
      .bind(
        completedAt,
        values.outcome,
        values.errorClass ?? null,
        values.httpStatus ?? null,
        values.parserStatus,
        values.diagnostic ?? null,
        attemptId,
        ownershipFence,
        attemptId,
        ownershipFence,
        completedAt,
      );
  }

  /** Keeps observer failures outside the durable polling contract. */
  function publish(event: PollEvent): void {
    try {
      observe.publish(event);
    } catch {
      // Observers are best effort and cannot alter a committed domain outcome.
    }
  }
}

/** Reports whether this runtime retry performed the terminal guarded write. */
function didCommitTerminalAttempt(results: Array<D1Result>): boolean {
  return (results.at(-1)?.meta.changes ?? 0) > 0;
}

/** Checks the metadata that would be used for ingestion without altering IDs or URLs. */
function checkMetadataField(field: string, value: string | null): void {
  if (
    value !== null &&
    (value.length > MAX_METADATA_FIELD_BYTES ||
      new TextEncoder().encode(value).length > MAX_METADATA_FIELD_BYTES)
  ) {
    throw new FeedStorageLimitError(
      `${field} exceeds the ${MAX_METADATA_FIELD_BYTES}-byte metadata limit`,
    );
  }
}

/** Prepares Item parameters for the guarded batch without making any D1 calls. */
async function prepareItemChunks(
  items: Array<ParsedFeedItem>,
  feed: FeedToCheck,
  documentBaseUrl: string,
  time: number,
): Promise<Array<ItemChunk>> {
  // A completed initial backload gates later inserts to a moving 24-hour
  // window, even when the first successful parse contained no Items.
  const backloadAnchor =
    feed.lastNewItemDiscoveredAt ?? feed.initialBackloadCompletedAt;
  const backloadCutoff =
    feed.initialBackloadCompletedAt !== null &&
    feed.initialBackloadCompletedAt !== undefined &&
    backloadAnchor !== null &&
    backloadAnchor !== undefined
      ? backloadAnchor - 24 * 60 * 60 * 1000
      : null;
  const rows = await Promise.all(
    items.map(async (item): Promise<ItemCommitRow | null> => {
      const publishedAt = item.isoDate
        ? new Date(item.isoDate).getTime()
        : time;
      if (backloadCutoff !== null && !(publishedAt >= backloadCutoff)) {
        return null;
      }

      const itemUrl = resolveUrl(item.link, documentBaseUrl);
      const guid = item.guid ?? itemUrl;

      if (!guid) {
        return null;
      }

      const title = item.title ?? null;
      const author = item.creator ?? item.author ?? null;
      checkMetadataField("Item title", title);
      checkMetadataField("Item URL", itemUrl);
      checkMetadataField("Item GUID", item.guid);
      checkMetadataField("Item author", author);

      const raw = [
        item.content,
        item.fullBody,
        item.summary,
        item.contentSnippet,
      ]
        .filter((content): content is string => Boolean(content))
        .reduce((best, text) => (text.length > best.length ? text : best), "");
      const cleaned =
        raw.length > 500 ? (extractReadableContent(raw) ?? raw) : raw;

      const content = trimContent(cleaned, MAX_CONTENT_BYTES);
      const full = completeFeedBody(item.fullBody);
      // Reader can choose a different field or strip visibility attributes.
      // Keep the original markup for inference only when it differs and fits.
      const alternateFeedBody =
        full &&
        full !== content &&
        new TextEncoder().encode(full).length <= MAX_CONTENT_BYTES
          ? full
          : null;
      return {
        id: await deriveItemId(guid),
        feedId: feed.id,
        title,
        url: itemUrl,
        content,
        hostname: articleUrl(itemUrl)?.hostname.replace(/\.$/, "") ?? null,
        alternateFeedBody,
        requiresRetrieval: !alternateFeedBody && (!full || full !== content),
        author,
        publishedAt,
        fetchedAt: time,
      };
    }),
  );

  return chunkItemRows(rows.filter((row) => row !== null));
}

/** Packs Item rows below the bound-value budget for one atomic D1 batch. */
function chunkItemRows(rows: Array<ItemCommitRow>): Array<ItemChunk> {
  const encoder = new TextEncoder();
  const chunks: Array<ItemChunk> = [];
  let candidates: Array<Candidate> = [];
  let current: Array<string> = [];
  let currentBytes = 2;

  for (const row of rows) {
    const { alternateFeedBody, ...stored } = row;
    const serialized = JSON.stringify(stored);
    const rowBytes = encoder.encode(serialized).length;

    // A row must fit on its own, including the brackets around the array.
    if (rowBytes + 2 > MAX_ITEM_JSON_ROW_BYTES) {
      throw new FeedStorageLimitError(
        `Item row exceeds the ${MAX_ITEM_JSON_ROW_BYTES}-byte JSON limit`,
      );
    }

    const { id, url, hostname, requiresRetrieval } = row;
    const candidate = {
      id,
      url,
      hostname,
      requiresRetrieval,
      alternateFeedBody,
    };
    // Both parameters use the same chunk boundaries. Only the alternate
    // body can make a candidate larger than its corresponding Item.
    const budget = alternateFeedBody
      ? Math.max(rowBytes, encoder.encode(JSON.stringify(candidate)).length)
      : rowBytes;
    const separatorBytes = current.length === 0 ? 0 : 1;

    if (
      current.length > 0 &&
      currentBytes + separatorBytes + budget > MAX_D1_JSON_PARAMETER_BYTES
    ) {
      chunks.push({ itemJson: `[${current.join(",")}]`, candidates });
      candidates = [];
      current = [];
      currentBytes = 2;
    }

    if (hostname) {
      candidates.push(candidate);
    }
    current.push(serialized);
    currentBytes += (current.length === 1 ? 0 : 1) + budget;
  }

  if (current.length > 0) {
    chunks.push({ itemJson: `[${current.join(",")}]`, candidates });
  }

  return chunks;
}

/** Reconstructs a completed logical attempt for a Workflow step retry. */
function resultFromAttempt(
  feedId: string,
  feedTitle: string,
  attempt: {
    outcome: FeedAttemptOutcome;
    newItems: number;
    errorClass: FeedAttemptErrorClass | null;
    diagnostic: string | null;
  },
): FeedPollResult {
  switch (attempt.outcome) {
    case "new_items":
    case "unchanged":
      return {
        feedId,
        feedTitle,
        outcome: attempt.outcome,
        newItems: attempt.newItems,
      };
    case "not_modified":
    case "rate_limited":
    case "skipped":
      return { feedId, feedTitle, outcome: attempt.outcome };
    case "failed":
      if (attempt.errorClass === null || attempt.errorClass === undefined) {
        throw new Error(
          `Completed attempt for Feed ${feedId} lacks an error class`,
        );
      }

      return {
        feedId,
        feedTitle,
        outcome: "failed",
        errorClass: attempt.errorClass,
        error: attempt.diagnostic ?? "Feed polling failed",
      };
  }
}

/** Rejects HTML pages before the lenient parser can ingest embedded Feed markup. */
function isHtmlDocument(document: string): boolean {
  const withoutProlog = document.replace(
    /^\s*(?:(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->)\s*)*/i,
    "",
  );

  // HTML permits omitted document tags; its doctype is still explicit evidence.
  return (
    /^<!DOCTYPE\s+html(?:\s|>)/i.test(withoutProlog) ||
    /^<(?:html|head|body)\b/i.test(withoutProlog)
  );
}

/** Uses a root xml:base when present, otherwise the requested Feed URL. */
function resolveDocumentBaseUrl(xml: string, feedUrl: string): string {
  const withoutComments = xml.replaceAll(/<!--[\s\S]*?-->/g, "");

  const rootAttributes =
    /<(?:[A-Za-z_][\w.-]*:)?(?:rss|feed)\b([^>]*)>/i.exec(
      withoutComments,
    )?.[1] ?? "";

  const declaredBase = /\bxml:base\s*=\s*(["'])(.*?)\1/i.exec(
    rootAttributes,
  )?.[2];

  return resolveUrl(declaredBase, feedUrl) ?? feedUrl;
}

/** Resolves parser-provided relative links while preserving malformed values for diagnostics. */
function resolveUrl(
  value: InferInput<typeof optionalUrlSchema>,
  baseUrl: string,
): string | null {
  const parsed = safeParse(optionalUrlSchema, value);

  if (!parsed.success || !parsed.output) {
    return null;
  }

  try {
    return new URL(parsed.output, baseUrl).href;
  } catch {
    return parsed.output;
  }
}

/** Keeps stored Item content within its UTF-8 byte bound without partial characters. */
function trimContent(content: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(content);

  if (encoded.length <= maxBytes) {
    return content;
  }

  return new TextDecoder().decode(encoded.slice(0, maxBytes), { stream: true });
}

/** Removes common credential-bearing URL detail and bounds stored diagnostics. */
function safeDiagnostic(message: string): string {
  const redacted = message
    .replaceAll(/(https?:\/\/)([^@\s/]+)@/gi, "$1[redacted]@")
    .replaceAll(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1?[redacted]")
    .replaceAll(/\b(Bearer|GoogleLogin)\s+[^\s]+/gi, "$1 [redacted]")
    .replaceAll(/\b(auth|token|key|secret)=([^\s&]+)/gi, "$1=[redacted]");

  return redacted.slice(0, 500);
}
