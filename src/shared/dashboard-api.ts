/**
 * Shared response types for the dashboard JSON API (`/app/api/*`).
 *
 * These types are the contract between the Hono handlers and the React
 * management client. They expose domain projections only — never D1
 * physical rows or credentials.
 */

export interface ReaderResponse {
  items: Array<ReaderItem>;
  continuation?: string;
}

export interface ReaderItem {
  id: string;
  title: string | null;
  feedTitle: string | null;
  publishedAt: number | null;
  author: string | null;
  url: string | null;
  isRead: boolean;
}

/** Both bodies are untrusted HTML. Sanitize before rendering either one. */
export interface ReaderItemResponse {
  feedContent: string | null;
  fullText: string | null;
  fullTextPending: boolean;
}

/** Breakdown of feeds needing attention, by evidence kind. */
export interface AttentionSummary {
  /** Rate-limited + failing + auto-deactivated; excludes manual pauses. */
  total: number;
  /** Latest check was HTTP 429. */
  rateLimited: number;
  /** Active feed with a persisted error streak. */
  failing: number;
  /** Deactivated automatically or for an unknown/legacy reason. */
  autoDeactivated: number;
  /** Manually paused feeds — deliberately excluded from `total`. */
  manuallyPaused: number;
}

/** GET /app/api/overview — summary card totals for the authenticated user. */
export interface OverviewResponse {
  /** Total subscribed feeds (includes deactivated subscriptions). */
  feedCount: number;
  /** Subscribed feeds not deactivated. */
  activeFeedCount: number;
  /** Subscribed feeds currently deactivated. */
  deactivatedFeedCount: number;
  /** Distinct retained items ingested in the past 7 elapsed days, scoped to the user's subscriptions. */
  newItemsLast7Days: number;
  /** Current read item_state rows whose latest read receipt was in the past 7 elapsed days. */
  markedReadLast7Days: number;
  /** Attention counts, split by kind (see AttentionSummary). */
  attention: AttentionSummary;
  /** Latest polling-cycle lifecycle, for the page-level subtitle. */
  latestCycle: CycleData;
  /** IANA timezone used for day-boundary display (DISPLAY_TIMEZONE). */
  timezone: string;
  /** Server time (epoch ms) when the response was generated. */
  generatedAt: number;
}

/** Reading panel: marked-read trend + top feeds, user-scoped. */
export interface ReadingPanelData {
  windowDays: number;
  /** Zero-filled per-day marked-read counts in display timezone; boundary
   *  days (oldest and today) are partial. */
  daily: Array<{ date: string; count: number }>;
  total: number;
  topFeeds: Array<{ feedId: string; title: string | null; count: number }>;
}

/** Per-feed health buckets derived from each subscribed feed's latest
 *  recorded attempt outcome. */
export interface FeedHealthData {
  /** Latest check stored new items. */
  successful: number;
  rateLimited: number;
  failed: number;
  /** Deliberately skipped (deactivated mid-cycle). */
  skipped: number;
  /** Attempt currently in progress. */
  running: number;
  /** Latest check completed with no new items (ok-0 or 304). */
  empty: number;
  /** No recorded attempt. */
  missing: number;
}

/** Latest polling-cycle lifecycle. */
export interface CycleData {
  state: "running" | "completed" | "empty" | "missing" | "unknown";
  ranAt: number | null;
  checkedFeeds: number | null;
}

/** Why a feed needs attention — drives the status pill, not color alone. */
export type AttentionKind = "rate_limited" | "failing" | "auto_deactivated";

/** One feed needing attention, linked to its detail page. */
export interface AttentionFeed {
  feedId: string;
  title: string | null;
  kind: AttentionKind;
  /** Plain-language evidence line (status, streak, last error). */
  detail: string;
}

/** GET /app/api/overview/panels — the panels beneath the summary cards. */
export interface OverviewPanelsResponse {
  reading: ReadingPanelData;
  feedHealth: FeedHealthData;
  cycle: CycleData;
  needsAttention: Array<AttentionFeed>;
  /** Manually paused feeds — a footnote, never counted as failures. */
  manuallyPaused: number;
  /** Optional Analytics Engine projection — degrades independently. */
  analyticsEngine:
    | { status: "ok"; trend30d: Array<{ day: string; newArticles: number }> }
    | { status: "unavailable" };
  generatedAt: number;
}

/** Current check health of a feed, derived from persisted state.
 *  `new` = never successfully checked; `rate_limited`/`failing`/`deactivated`
 *  from the last check outcome and error streak. */
export type FeedStatus =
  | "active"
  | "new"
  | "rate_limited"
  | "failing"
  | "deactivated";

/** One subscription row in GET /app/api/feeds. */
export interface FeedListItem {
  feedId: string;
  subscriptionId: string;
  title: string | null;
  feedUrl: string;
  htmlUrl: string | null;
  folder: string | null;
  status: FeedStatus;
  /** Last check that completed successfully (200 or 304); null = never. */
  lastSuccessfulAt: number | null;
  /** Last check attempt of any outcome; null = never checked. */
  lastCheckedAt: number | null;
  /** When the feed next becomes eligible for polling; null if never checked. */
  nextCheckAt: number | null;
  /** Last check that stored new items; null = never produced items. */
  lastNewItemAt: number | null;
  consecutiveErrors: number;
  lastError: string | null;
  checkIntervalMinutes: number;
  deactivatedAt: number | null;
  /** Persisted Deactivation reason; null for legacy rows without a recorded reason. */
  deactivatedReason:
    | "manual"
    | "automatic_transient"
    | "automatic_permanent"
    | "legacy_unknown"
    | null;
  /** True when the feed is deactivated with no recorded reason (pre-migration state). */
  legacyUncertain: boolean;
}

/** GET /app/api/feeds — all of the user's subscriptions. */
export interface FeedsResponse {
  feeds: Array<FeedListItem>;
  folders: Array<string>;
  generatedAt: number;
}

/** GET /app/api/feeds/:feedId — current-state detail for one subscription. */
export interface FeedDetailResponse extends FeedListItem {
  summaryRules: Array<{ hostname: string; enabled: boolean }>;
  /** True once the feed has completed at least one successful check —
   *  the initial ingest is done; false while it's still pending. */
  backloadComplete: boolean;
}

/** DELETE /app/api/feeds/:feedId — confirms the Subscription was removed. */
export interface RemoveSubscriptionResponse {
  removed: true;
}

/** Terminal outcome of one recorded feed check; `in_progress` is derived
 *  from a missing status (row written at attempt start). */
export type AttemptStatus =
  | "ok"
  | "not_modified"
  | "rate_limited"
  | "error"
  | "skipped"
  | "in_progress";

/** One attempt row in GET /app/api/feeds/:feedId/attempts. */
export interface FeedAttempt {
  id: string;
  cycleRunId: string | null;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  status: AttemptStatus;
  httpStatus: number | null;
  /** http | network | parse | null */
  errorKind: string | null;
  errorMessage: string | null;
  /** success | fallback | failure | not_attempted */
  parserState: string | null;
  itemsAdded: number | null;
  /** Items durably attributed to this attempt (items.attempt_id). */
  items: Array<{ id: string; title: string | null; url: string | null }>;
}

/** GET /app/api/feeds/:feedId/attempts — paginated attempt history. */
export interface FeedAttemptsResponse {
  attempts: Array<FeedAttempt>;
  /** Opaque cursor for the next page; null when history is exhausted. */
  nextCursor: string | null;
  /** Streaks over retained terminal checked attempts; `lowerBound` when
   *  the scan hit its bound with older rows remaining. */
  streaks: {
    problem: { count: number; lowerBound: boolean };
    rateLimited: { count: number; lowerBound: boolean };
  };
  /** Problem checks (failed + rate-limited) over the labeled window, grouped
   *  by recorded evidence; highest count first. */
  problemGroups: {
    windowDays: number;
    groups: Array<{
      /** rate_limited | http | network | parse | unknown */
      kind: string;
      /** Structured HTTP status when one was recorded. */
      httpStatus: number | null;
      count: number;
      lastAt: number;
      lastMessage: string | null;
    }>;
  };
  /** legacy = feed checked before attempt tracking; empty = never checked. */
  historyState: "ok" | "legacy" | "empty";
  retentionDays: number;
  generatedAt: number;
}

/** POST /app/api/import — OPML import outcome. */
export interface ImportResponse {
  imported: number;
  duplicates: number;
  errors: Array<string>;
}

/** POST /app/api/feeds/sync — manual sync trigger outcome. */
export interface SyncResponse {
  triggered: boolean;
  /** Feeds the run will check (due-time eligibility honored unless forced). */
  eligible: number;
  forced: boolean;
  instanceId: string;
}

/** One API Token as listed on Access. Never carries the hash or raw value. */
export interface ApiTokenSummary {
  id: string;
  name: string;
  createdAt: number;
  /** Coarse last-observed GReader use (refreshed at most hourly); null = never. */
  lastUsedAt: number | null;
  /** null = active. */
  revokedAt: number | null;
}

/** How GReader clients connect to this deployment (FreshRSS dialect). */
export interface ConnectionInfo {
  mode: "FreshRSS";
  serverUrl: string;
  username: string;
}

/** GET /app/api/tokens — the User's tokens plus connection instructions. */
export interface TokensResponse {
  tokens: Array<ApiTokenSummary>;
  connection: ConnectionInfo;
  /** Granularity of `lastUsedAt` in minutes. */
  lastUsedResolutionMinutes: number;
  generatedAt: number;
}

/** POST /app/api/tokens — the only response that ever contains `rawToken`. */
export interface GenerateTokenResponse {
  token: ApiTokenSummary;
  rawToken: string;
}

/** DELETE /app/api/tokens/:id — the revoked token. */
export interface RevokeTokenResponse {
  token: ApiTokenSummary;
}

/** Time windows offered by the Reading page, in display-timezone days. */
export const READING_WINDOWS = [7, 14, 30] as const;

export type ReadingWindowDays = (typeof READING_WINDOWS)[number];

/** One display-timezone calendar day in the Reading daily series. */
export interface ReadingDay {
  /** YYYY-MM-DD in the display timezone. */
  date: string;
  count: number;
  /** True for the current day, which is still accumulating receipts. */
  partial: boolean;
}

/** One subscribed feed's marked-read count within the window. */
export interface ReadingFeedRow {
  feedId: string;
  title: string | null;
  feedUrl: string;
  deactivated: boolean;
  count: number;
}

/** GET /app/api/reading?days=7|14|30 — marked-read metrics for the user's
 *  current subscriptions. Counts are current read=true Item State grouped by
 *  the latest server receipt of a mark-read (`read_at`), not reading time. */
export interface ReadingResponse {
  days: ReadingWindowDays;
  /** IANA timezone defining day boundaries (DISPLAY_TIMEZONE). */
  timezone: string;
  /** Inclusive epoch-ms start (local midnight of the first day). */
  windowStart: number;
  /** Exclusive epoch-ms end (local midnight after the last day). */
  windowEnd: number;
  /** Equals the sum of `daily` and of `byFeed`. */
  markedRead: number;
  /** Every day in the window, oldest first; missing days are zero. */
  daily: Array<ReadingDay>;
  /** Feeds with at least one marked-read item in the window, highest first. */
  byFeed: Array<ReadingFeedRow>;
  subscriptionCount: number;
  /** Currently starred items in the user's subscriptions — not windowed. */
  starredCount: number;
  /** ITEM_RETENTION_DAYS: unstarred items (and their state) are purged after this. */
  retentionDays: number;
  generatedAt: number;
}
