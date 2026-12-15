import { createLogger } from "@workers-powertools/logger";
import { createApiTokenLifecycle } from "../domain/tokens";
import type { PollTriggerReason } from "../feed/poll";
import { createRetentionManager } from "../feed/retention";

type CronEnv = Pick<Env, "DB"> & {
  ITEM_RETENTION_DAYS: string;
};

type PollingWorkflow = Pick<
  Cloudflare.Exports["FeedPollingWorkflow"],
  "create"
>;

/** Maps deployed schedules to their log operation names. */
function cronOperation(cron: string) {
  switch (cron) {
    case "*/30 * * * *":
      return "triggerPolling";
    case "0 3 * * *":
      return "weeklyCleanup";
    default:
      return "unknownCron";
  }
}

/** Dispatches scheduled work and emits one event for its outcome. */
export async function scheduled(
  event: Pick<ScheduledController, "cron">,
  env: CronEnv,
  ctx: ExecutionContext,
  workflow: PollingWorkflow,
): Promise<void> {
  const operation = cronOperation(event.cron);
  const log = createLogger({ service: "my-greader", operation, env, ctx });
  log.set({ cron: event.cron });

  try {
    switch (operation) {
      case "triggerPolling": {
        const instanceId = await triggerFeedPollingWorkflow(workflow);
        log.info("feed polling workflow started", {
          instanceId,
          triggerReason: "scheduled",
        });
        return;
      }
      case "weeklyCleanup": {
        const itemRetentionDays = Number.parseInt(
          env.ITEM_RETENTION_DAYS ?? "30",
          10,
        );
        log.set({ itemRetentionDays });
        const purgedTokens = await createApiTokenLifecycle(
          env.DB,
        ).purgeRevoked();
        log.set({ purgedTokens });
        const result = await createRetentionManager(env.DB).purge(
          itemRetentionDays,
        );
        log.set({ ...result });

        if (result.itemsBacklogRemaining || result.cycleRunsBacklogRemaining) {
          log.warn("retention backlog remains");
        } else {
          log.info("purged retained data");
        }
        return;
      }
      case "unknownCron":
        log.warn("unknown cron schedule");
    }
  } catch (error) {
    log.error("cron operation failed", { error });
    throw error;
  } finally {
    log.emit();
  }
}

/** Starts polling for a cron or dashboard caller, which owns the outcome log. */
export async function triggerFeedPollingWorkflow(
  workflow: PollingWorkflow,
  triggerReason: PollTriggerReason = "scheduled",
): Promise<string> {
  const instance = await workflow.create({ params: { triggerReason } });

  return instance.id;
}
