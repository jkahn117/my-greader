import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { WorkflowEntrypoint } from "cloudflare:workers";
import { dispatchFullText } from "../feed/full-text-scheduling";
import type { ItemQueue } from "../feed/item-jobs";
import { dispatchSummaries } from "../feed/summary-jobs";
import { createLogger } from "@workers-powertools/logger";
import type { Logger } from "@workers-powertools/logger";
import { logFeedAttemptCompletion } from "../lib/polling-telemetry";
import { createMetrics, ParseStatus } from "../lib/metrics";
import { createFeedPoller, createPollingCycleManager } from "../feed/poll";
import type {
  FeedTransport,
  PollObserver,
  PollingCycleSummary,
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
  const cycleRunId = event.instanceId;
  const { triggerReason } = event.payload;
  const logOptions = {
    service: "my-greader",
    operation: "pollCycle",
    env,
    requestId: cycleRunId,
  };
  const log = createLogger(logOptions);
  log.set({ cycleRunId, triggerReason });

  try {
    const summary = await pollWorkflow(
      env,
      step,
      triggerReason,
      cycleRunId,
      log,
    );

    log.set({ stepName: "dispatch-summaries" });
    // Recovery runs even on an empty cycle. Never retry polling for a queue outage.
    const dispatch = await step.do("dispatch-summaries", () =>
      dispatchCycleJobs(env, "SUMMARY_QUEUE", dispatchSummaries),
    );
    log.set({ stepName: "dispatch-full-text" });
    const fullTextDispatch = await step.do("dispatch-full-text", () =>
      dispatchCycleJobs(env, "FULL_TEXT_QUEUE", dispatchFullText),
    );

    log.set({ stepName: "log-cycle" });
    await step.do("log-cycle", async () => {
      if (dispatch?.error) {
        log.warn("Summary dispatch failed; will retry next cycle");
      }
      if (fullTextDispatch?.error) {
        log.warn("Full-text dispatch failed; will retry next cycle");
      }
      log.info("feed polling cycle complete", {
        fullTextDispatch,
        ...summary,
        dispatch,
        stepName: undefined,
      });
      emitPollingLog(log);
    });
  } catch (error) {
    // A failed acknowledgment can arrive after the success log has emitted.
    const failureLog = log.emitted ? createLogger(logOptions) : log;
    failureLog.error("feed polling workflow failed", {
      cycleRunId,
      triggerReason,
      error,
    });
    emitPollingLog(failureLog);

    try {
      const analytics = env.ANALYTICS;
      using _analyticsDisposer = rpcDisposer(analytics);
      const metrics = createMetrics(
        analytics,
        env.ANALYTICS_ENABLED !== "false",
        log.requestId,
      );
      metrics.recordCycleError({
        error: error instanceof Error ? error.message : String(error),
      });
      await metrics.flush();
    } catch {
      // Do not mask the domain or infrastructure failure with metrics delivery.
    }
    throw error;
  }
}

/** Count acknowledged batches only. Pending jobs remain eligible next cycle. */
async function dispatchCycleJobs(
  env: PollingWorkflowEnv,
  binding: "SUMMARY_QUEUE" | "FULL_TEXT_QUEUE",
  send: typeof dispatchSummaries,
): Promise<{ sentIds: number; error?: string } | undefined> {
  let sentIds = 0;
  try {
    const queue = env[binding];
    if (!queue) {
      return;
    }
    using _queue = rpcDisposer(queue);
    const db = env.DB;
    using _db = rpcDisposer(db);
    await send(db, {
      async sendBatch(messages) {
        const batch = Array.from(messages);
        const response = await queue.sendBatch(batch);
        sentIds += batch.length;
        return response;
      },
    });
    return { sentIds };
  } catch (error) {
    return {
      sentIds,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function emitPollingLog(log: Logger): void {
  try {
    log.emit();
  } catch {
    // A log sink cannot change the Workflow result.
  }
}

/** Coordinates selection and step placement while FeedPoller owns Feed policy. */
async function pollWorkflow(
  env: PollingWorkflowEnv,
  step: WorkflowStepRunner,
  triggerReason: PollTriggerReason,
  cycleRunId: string,
  log: Logger,
) {
  const stepName =
    triggerReason === "forced" ? "get-all-active-feeds" : "get-due-feeds";
  log.set({ stepName });
  const { feeds: dueFeeds, totalActiveFeeds } = await step.do(
    stepName,
    async () => {
      const d1 = env.DB;
      using _d1Disposer = rpcDisposer(d1);
      const cycles = createPollingCycleManager(d1, () => Date.now());
      return await cycles.begin(cycleRunId, triggerReason);
    },
  );
  const selectedFeeds = dueFeeds.length;

  if (selectedFeeds === 0) {
    return {
      totalActiveFeeds,
      selectedFeeds,
      checkedFeeds: 0,
      newArticles: 0,
      failedFeeds: 0,
      skippedFeeds: 0,
    };
  }

  // ------------------------------------------------------------------
  // Steps 2…N — one step per batch of FEEDS_PER_STEP feeds.
  // Within each step, feeds are fetched concurrently to minimise wall time.
  // Sequential steps each run in a fresh Worker invocation with a new budget.
  // ------------------------------------------------------------------

  for (let i = 0; i < dueFeeds.length; i += FEEDS_PER_STEP) {
    const batch = dueFeeds.slice(i, i + FEEDS_PER_STEP);
    const batchIndex = Math.floor(i / FEEDS_PER_STEP);

    const stepName = `fetch-batch-${batchIndex}`;
    log.set({ stepName });
    await step.do(stepName, async () => {
      const d1 = env.DB;
      const analytics = env.ANALYTICS;
      using _d1Disposer = rpcDisposer(d1);
      using _analyticsDisposer = rpcDisposer(analytics);

      const metrics = createMetrics(
        analytics,
        env.ANALYTICS_ENABLED !== "false",
        log.requestId,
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
              logFeedAttemptCompletion(event, env);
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
        log.set({
          feedMetricsError:
            error instanceof Error ? error.message : String(error),
        });
      }

      const rejected = settled.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );

      if (rejected) {
        throw rejected.reason;
      }
    });
  }

  // ------------------------------------------------------------------
  // Final step: reconcile the durable Cycle Run, then emit optional metrics.
  // ------------------------------------------------------------------

  log.set({ stepName: "record-cycle" });
  const summary = await step.do(
    "record-cycle",
    async (): Promise<PollingCycleSummary> => {
      const d1 = env.DB;
      using _d1Disposer = rpcDisposer(d1);
      const cycles = createPollingCycleManager(d1, () => Date.now());
      const summary = await cycles.complete(
        cycleRunId,
        selectedFeeds,
        totalActiveFeeds,
      );
      try {
        const analytics = env.ANALYTICS;
        using _analyticsDisposer = rpcDisposer(analytics);
        const metrics = createMetrics(
          analytics,
          env.ANALYTICS_ENABLED !== "false",
          log.requestId,
        );
        metrics.recordCycle({
          totalActiveFeeds,
          dueFeeds: selectedFeeds,
          checkedFeeds: summary.checkedFeeds,
          newArticles: summary.newItems,
          failedFeeds: summary.failedFeeds,
        });
        await metrics.flush();
      } catch (error) {
        log.set({
          cycleMetricsError:
            error instanceof Error ? error.message : String(error),
        });
      }
      return summary;
    },
  );

  return {
    totalActiveFeeds,
    selectedFeeds,
    checkedFeeds: summary.checkedFeeds,
    newArticles: summary.newItems,
    failedFeeds: summary.failedFeeds,
    skippedFeeds: summary.skippedFeeds,
  };
}

/** Builds the durable logical attempt ID reused by Workflow step retries. */
function attemptIdFor(cycleRunId: string, feedId: string): string {
  return `${cycleRunId}:${feedId}`;
}
