import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { WorkflowEntrypoint } from "cloudflare:workers";
import { dispatchFullText } from "../feed/full-text-scheduling";
import type { ItemQueue } from "../feed/item-jobs";
import { dispatchSummaries } from "../feed/summary-jobs";
import { logger } from "../lib/logger";
import { logFeedAttemptCompletion } from "../lib/polling-telemetry";
import { createMetrics, ParseStatus } from "../lib/metrics";
import { createFeedPoller, createPollingCycleManager } from "../feed/poll";
import type {
  FeedTransport,
  PollObserver,
  PollTriggerReason,
} from "../feed/poll";

type Params = { triggerReason: PollTriggerReason };

/** Bindings used by the polling workflow, including values overridden by tests. */
export type PollingWorkflowEnv = Pick<Env, "DB" | "ANALYTICS"> & {
  ANALYTICS_ENABLED: string;
  SUMMARY_QUEUE?: ItemQueue;
  FULL_TEXT_QUEUE?: ItemQueue;
};

/** Minimal Workflow step contract used by the adapter and its local tests. */
export interface WorkflowStepRunner {
  do<T extends object | void>(
    name: string,
    callback: () => Promise<T>,
  ): Promise<T>;
}

// Each Feed uses up to four subrequests: attempt start/replay check, HTTP,
// atomic D1 completion, and committed-result read. Eight concurrent Feeds stay
// below the 50-subrequest budget with headroom for metrics delivery.
const FEEDS_PER_STEP = 8;

// ---------------------------------------------------------------------------
// rpcDisposer
//
// Background: inside a WorkflowEntrypoint, `this.env.DB` and similar bindings
// are not plain objects — at runtime they are RPC stubs (proxy objects) that
// hold an open connection back to the Cloudflare runtime. These stubs must be
// explicitly "disposed" (connection closed) when a step finishes, otherwise
// the runtime logs a warning: "RPC result not disposed".
//
// TypeScript's `using` declaration (TC39 Explicit Resource Management) handles
// disposal automatically: when a `using x = ...` variable goes out of scope,
// it calls `x[Symbol.dispose]()`. This requires the object to implement the
// `Disposable` interface (i.e. have a `[Symbol.dispose]` method).
//
// The problem: Cloudflare's TypeScript types for bindings like `D1Database` do
// not declare `[Symbol.dispose]`, even though the runtime object actually has
// it (the stub inherits it from `StubBase`). So TypeScript won't let you write
// `using d1 = this.env.DB` without an explicit cast.
//
// The adapter keeps the binding's useful type separate from its runtime
// disposal capability. Local test bindings have no disposer and use a no-op.
// ---------------------------------------------------------------------------
type RpcBinding = D1Database | AnalyticsEngineDataset | ItemQueue;

function rpcDisposer(binding: RpcBinding): Disposable {
  return {
    [Symbol.dispose]() {
      if (!(Symbol.dispose in binding)) {
        return;
      }

      const dispose = binding[Symbol.dispose];

      if (typeof dispose === "function") {
        dispose.call(binding);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// FeedPollingWorkflow
//
// Triggered every 30 minutes by the cron handler.
//
// Why Workflows instead of a plain cron handler?
// A single Worker invocation on the free plan has a budget of 50 subrequests.
// Each Feed poll uses several D1 and HTTP subrequests. A plain cron handler
// would hit the invocation limit. Workflows solve this because
// each sequential step.do() runs in its own fresh Worker invocation with its
// own fresh 50-subrequest budget. There is no limit on the number of steps.
//
// Batching strategy:
//   - Feeds within a batch are fetched concurrently (Promise.allSettled) to
//     minimise wall time. Concurrent fetches within one step share that step's
//     budget, so the batch size leaves room for up to four subrequests per Feed.
//   - Batches are processed sequentially (one step.do per batch), each in a
//     fresh invocation, so total feed count is not constrained by subrequests.
//
// Error handling:
//   - Individual feed failures are caught inside Promise.allSettled and
//     returned as a terminal FeedPollResult. They do not fail the step.
//   - Step-level failures (e.g. D1 outage, binding error) will be retried by
//     the Workflow runtime before propagating.
//   - run() wraps everything in a try/catch that logs the full error message
//     and emits a cycle_error metric so failures are visible in the dashboard.
// ---------------------------------------------------------------------------

export class FeedPollingWorkflow extends WorkflowEntrypoint<Env, Params> {
  async run(event: WorkflowEvent<Params>, step: WorkflowStep): Promise<void> {
    return runFeedPollingWorkflow(this.env, event, step);
  }
}

/** Runs the Workflow adapter through an exported seam shared with local tests. */
export async function runFeedPollingWorkflow(
  env: PollingWorkflowEnv,
  event: WorkflowEvent<Params>,
  step: WorkflowStepRunner,
): Promise<void> {
  using _ctx = logger.withRpcContext({
    correlationId: event.instanceId,
    agent: "FeedPollingWorkflow",
    instanceId: event.instanceId,
    extra: { cycleRunId: event.instanceId },
  });

  try {
    await pollWorkflow(
      env,
      step,
      event.payload.triggerReason,
      event.instanceId,
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    logger.error("feed polling workflow failed", {
      error: errorMessage,
      stack,
    });

    try {
      using _analyticsDisposer = rpcDisposer(env.ANALYTICS);
      const analytics = env.ANALYTICS;

      const metrics = createMetrics(
        analytics,
        env.ANALYTICS_ENABLED !== "false",
      );

      metrics.recordCycleError({ error: errorMessage });
      await metrics.flush();
    } catch {
      // Do not mask the domain or infrastructure failure with metrics delivery.
    }

    throw error;
  }

  // Recovery runs even on an empty cycle. Never retry polling for a queue outage.
  for (const [name, binding, dispatch, label] of [
    ["dispatch-summaries", "SUMMARY_QUEUE", dispatchSummaries, "Summary"],
    ["dispatch-full-text", "FULL_TEXT_QUEUE", dispatchFullText, "Full-text"],
  ] as const) {
    await step.do(name, async () => {
      try {
        const queue = env[binding];
        if (!queue) {
          return;
        }
        const db = env.DB;
        using _queue = rpcDisposer(queue);
        using _db = rpcDisposer(db);
        await dispatch(db, queue);
      } catch {
        logger.warn(`${label} dispatch failed; will retry next cycle`, {
          cycleRunId: event.instanceId,
        });
      }
    });
  }
}

/** Coordinates selection and step placement while FeedPoller owns Feed policy. */
async function pollWorkflow(
  env: PollingWorkflowEnv,
  step: WorkflowStepRunner,
  triggerReason: PollTriggerReason,
  cycleRunId: string,
): Promise<void> {
  // ------------------------------------------------------------------
  // Step 1 — query feeds that are due for a check (or all active feeds when forced)
  // ------------------------------------------------------------------

  const force = triggerReason === "forced";
  const stepName = force ? "get-all-active-feeds" : "get-due-feeds";

  const { feeds: dueFeeds, totalActiveFeeds } = await step.do(
    stepName,
    async () => {
      try {
        using _d1Disposer = rpcDisposer(env.DB);
        const d1 = env.DB;
        const cycles = createPollingCycleManager(d1, () => Date.now());

        return await cycles.begin(cycleRunId, triggerReason);
      } catch (error) {
        logger.error("get-due-feeds step failed", {
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        });
        throw error;
      }
    },
  );

  logger.info("feed polling cycle starting", {
    cycleRunId,
    totalActiveFeeds,
    dueFeeds: dueFeeds.length,
  });

  if (dueFeeds.length === 0) {
    logger.info("no feeds due, skipping cycle", { cycleRunId });

    return;
  }

  // ------------------------------------------------------------------
  // Steps 2…N — one step per batch of FEEDS_PER_STEP feeds.
  // Within each step, feeds are fetched concurrently to minimise wall time.
  // Sequential steps each run in a fresh Worker invocation with a new budget.
  // ------------------------------------------------------------------

  for (let i = 0; i < dueFeeds.length; i += FEEDS_PER_STEP) {
    const batch = dueFeeds.slice(i, i + FEEDS_PER_STEP);
    const batchIndex = Math.floor(i / FEEDS_PER_STEP);

    await step.do(`fetch-batch-${batchIndex}`, async () => {
      try {
        using _d1Disposer = rpcDisposer(env.DB);
        using _analyticsDisposer = rpcDisposer(env.ANALYTICS);
        const d1 = env.DB;
        const analytics = env.ANALYTICS;

        const metrics = createMetrics(
          analytics,
          env.ANALYTICS_ENABLED !== "false",
        );

        const transport: FeedTransport = {
          get(url, headers) {
            return fetch(url, {
              headers,
              signal: AbortSignal.timeout(15_000),
            });
          },
        };

        const observer: PollObserver = {
          publish(event) {
            switch (event.kind) {
              case "feedAttemptCompleted":
                logFeedAttemptCompletion(event, logger);
                break;
              case "feedPolled":
                metrics.recordParse({
                  feedId: event.feedId,
                  status:
                    event.parseStatus === "fallback"
                      ? ParseStatus.FALLBACK
                      : ParseStatus.SUCCESS,
                  durationMs: event.durationMs,
                  articleCount: event.newItems,
                });
                break;
              case "feedNotModified":
                break;
              case "feedRateLimited":
                metrics.recordFetchError({
                  feedId: event.feedId,
                  httpStatus: 429,
                });
                break;
              case "feedFetchFailed":
                if (event.status) {
                  metrics.recordFetchError({
                    feedId: event.feedId,
                    httpStatus: event.status,
                  });
                }

                break;
              case "feedParseFailed":
                metrics.recordParse({
                  feedId: event.feedId,
                  status: ParseStatus.FAILURE,
                  durationMs: 0,
                  error: event.error,
                });
                break;
              case "feedDeactivated":
                break;
            }
          },
        };

        const poller = createFeedPoller(d1, transport, observer, () =>
          Date.now(),
        );

        const settled = await Promise.allSettled(
          batch.map((feed) =>
            poller.poll(feed, {
              cycleRunId,
              attemptId: attemptIdFor(cycleRunId, feed.id),
            }),
          ),
        );

        try {
          await metrics.flush();
        } catch (error) {
          logger.warn("Feed metrics delivery failed", {
            cycleRunId,
            error: error instanceof Error ? error.message : String(error),
          });
        }

        const rejected = settled.find(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        );

        if (rejected) {
          throw rejected.reason;
        }
      } catch (error) {
        logger.error(`fetch-batch-${batchIndex} step failed`, {
          batchIndex,
          batchSize: batch.length,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        });
        throw error;
      }
    });
  }

  // ------------------------------------------------------------------
  // Final step: reconcile the durable Cycle Run, then emit optional metrics.
  // ------------------------------------------------------------------

  const summary = await step.do("record-cycle", async () => {
    try {
      using _d1Disposer = rpcDisposer(env.DB);
      using _analyticsDisposer = rpcDisposer(env.ANALYTICS);
      const d1 = env.DB;
      const analytics = env.ANALYTICS;

      const metrics = createMetrics(
        analytics,
        env.ANALYTICS_ENABLED !== "false",
      );

      const cycles = createPollingCycleManager(d1, () => Date.now());

      const summary = await cycles.complete(
        cycleRunId,
        dueFeeds.length,
        totalActiveFeeds,
      );

      metrics.recordCycle({
        totalActiveFeeds,
        dueFeeds: dueFeeds.length,
        checkedFeeds: summary.checkedFeeds,
        newArticles: summary.newItems,
        failedFeeds: summary.failedFeeds,
      });

      try {
        await metrics.flush();
      } catch (error) {
        logger.warn("Cycle metrics delivery failed", {
          cycleRunId,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      return summary;
    } catch (error) {
      logger.error("record-cycle step failed", {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      throw error;
    }
  });

  logger.info("feed polling cycle complete", {
    cycleRunId,
    totalActiveFeeds,
    selectedFeeds: dueFeeds.length,
    checkedFeeds: summary.checkedFeeds,
    newArticles: summary.newItems,
    failedFeeds: summary.failedFeeds,
    skippedFeeds: summary.skippedFeeds,
  });
}

/** Builds the durable logical attempt ID reused by Workflow step retries. */
function attemptIdFor(cycleRunId: string, feedId: string): string {
  return `${cycleRunId}:${feedId}`;
}
