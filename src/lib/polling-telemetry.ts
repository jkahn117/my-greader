import { createLogger } from "@workers-powertools/logger";
import type { FeedAttemptCompletion } from "../feed/poll";

const failureGuidance = {
  network: {
    why: "The Feed request or response body could not be read.",
    fix: "Check whether the publisher responds and the Feed is within the response size limit.",
  },
  http: {
    why: "The publisher returned an unsuccessful HTTP status.",
    fix: "Check the HTTP status and whether the Feed URL is still accessible.",
  },
  parse: {
    why: "The Feed could not be parsed or exceeded an ingestion limit.",
    fix: "Check the diagnostic and validate the publisher's Feed.",
  },
};

/** Formats terminal evidence for both Workflow and management cancellation adapters. */
export function logFeedAttemptCompletion(
  attempt: FeedAttemptCompletion,
  env: Pick<Env, "DB"> & { POWERTOOLS_LOG_LEVEL?: string },
): void {
  const log = createLogger({
    service: "my-greader",
    operation: "pollFeed",
    env,
  });
  log.set({
    eventName: "feed_attempt_completed",
    cycleRunId: attempt.cycleRunId,
    attemptId: attempt.attemptId,
    feedId: attempt.feedId,
    outcome: attempt.outcome,
    errorClass: attempt.errorClass,
    httpStatus: attempt.httpStatus,
    parserStatus: attempt.parserStatus,
    newItems: attempt.newItems,
    diagnostic: attempt.diagnostic,
  });

  const message = "feed polling attempt completed";
  if (attempt.outcome === "failed") {
    log.error(message, {
      error: attempt.diagnostic ?? undefined,
      ...(attempt.errorClass && failureGuidance[attempt.errorClass]),
    });
  } else if (attempt.outcome === "rate_limited") {
    log.warn(message);
  } else {
    log.info(message);
  }
  log.emit();
}
