// Optional business metrics. Durable dashboard history comes from D1.
import {
  AnalyticsEngineBackend,
  createMetrics as createRecorder,
  defineMetrics,
  MetricUnit,
} from "@workers-powertools/metrics";

export enum ParseStatus {
  SUCCESS = "success",
  FAILURE = "failure",
  FALLBACK = "fallback", // parsed OK via lenient fallback parser
}

export interface ParseEvent {
  feedId: string;
  status: ParseStatus;
  durationMs: number;
  articleCount?: number;
  error?: string;
}

export interface ReadEvent {
  userId: string;
  articleId: string;
  feedId: string;
}

export interface SubscriptionEvent {
  userId: string;
  feedId: string;
  action: "subscribe" | "unsubscribe" | "edit";
  folder?: string;
}

export interface CycleEvent {
  totalActiveFeeds: number;
  dueFeeds: number;
  checkedFeeds: number;
  newArticles: number;
  failedFeeds: number;
}

export interface CycleErrorEvent {
  error: string;
}

export interface FetchErrorEvent {
  feedId: string;
  httpStatus: number;
}

// Dimension order fixes the column layout from blob6 onward. Keep the reader
// in src/feed/analytics.ts in sync and append new dimensions at the end.
const definitions = defineMetrics({
  feed_parse_duration_ms: {
    unit: MetricUnit.Milliseconds,
    dimensions: ["feedId", "status"],
  },
  feed_new_articles: { unit: MetricUnit.Count, dimensions: ["feedId"] },
  feed_parse_failure: {
    unit: MetricUnit.Count,
    dimensions: ["feedId", "error"],
  },
  article_read: { unit: MetricUnit.Count, dimensions: ["userId", "feedId"] },
  subscription_change: {
    unit: MetricUnit.Count,
    dimensions: ["userId", "action"],
  },
  cycle_new_articles: { unit: MetricUnit.Count },
  cycle_failed_feeds: { unit: MetricUnit.Count },
  cycle_checked_feeds: { unit: MetricUnit.Count },
  cycle_error: { unit: MetricUnit.Count, dimensions: ["error"] },
  feed_fetch_error: {
    unit: MetricUnit.Count,
    dimensions: ["feedId", "httpStatus"],
  },
});

interface MetricsApi {
  recordParse(e: ParseEvent): void;
  recordRead(e: ReadEvent): void;
  recordSubscription(e: SubscriptionEvent): void;
  recordCycle(e: CycleEvent): void;
  recordCycleError(e: CycleErrorEvent): void;
  recordFetchError(e: FetchErrorEvent): void;
  flush(): Promise<void>;
}

/** Interprets the string-valued analytics feature binding. */
export function analyticsEnabled(value: string): boolean {
  return value !== "false";
}

/** Buffers metrics for one unit of work. Pass the logger's requestId, then flush once the work is done. */
export function createMetrics(
  analyticsBinding: AnalyticsEngineDataset | undefined,
  enabled: boolean,
  requestId: string,
): MetricsApi {
  const metrics =
    analyticsBinding && enabled
      ? createRecorder({
          definitions,
          backend: new AnalyticsEngineBackend({ binding: analyticsBinding }),
          namespace: "rss-reader",
          service: "my-greader",
          requestId,
        })
      : undefined;

  return {
    recordParse(e: ParseEvent) {
      metrics?.add("feed_parse_duration_ms", e.durationMs, {
        feedId: e.feedId,
        status: e.status,
      });

      if (e.articleCount) {
        metrics?.add("feed_new_articles", e.articleCount, {
          feedId: e.feedId,
        });
      }

      if (e.error) {
        metrics?.add("feed_parse_failure", 1, {
          feedId: e.feedId,
          error: e.error.slice(0, 128),
        });
      }
    },

    recordRead(e: ReadEvent) {
      metrics?.add("article_read", 1, {
        userId: e.userId,
        feedId: e.feedId,
      });
    },

    recordSubscription(e: SubscriptionEvent) {
      metrics?.add("subscription_change", 1, {
        userId: e.userId,
        action: e.action,
      });
    },

    recordCycle(e: CycleEvent) {
      metrics?.add("cycle_new_articles", e.newArticles);
      metrics?.add("cycle_failed_feeds", e.failedFeeds);
      metrics?.add("cycle_checked_feeds", e.checkedFeeds);
    },

    recordCycleError(e: CycleErrorEvent) {
      metrics?.add("cycle_error", 1, {
        error: e.error.slice(0, 128),
      });
    },

    recordFetchError(e: FetchErrorEvent) {
      metrics?.add("feed_fetch_error", 1, {
        feedId: e.feedId,
        httpStatus: String(e.httpStatus),
      });
    },

    flush() {
      return metrics?.flush() ?? Promise.resolve();
    },
  };
}

export type Metrics = MetricsApi;
