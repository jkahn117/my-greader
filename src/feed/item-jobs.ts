import { logger } from "../lib/logger";

const BATCH_SIZE = 100;
export const MAX_DISPATCH_ITEMS = 10 * BATCH_SIZE;
export const MAX_ATTEMPTS = 3;
const CLAIM_MS = 5 * 60_000;

// Bind the current time at the point of claim or recovery.
export const available =
  "(status = 'pending' OR (status = 'processing' AND claim_expires_at <= ?))";

export type ItemQueue = Pick<Queue<string>, "sendBatch">;

/** Send a bounded snapshot. The processor keeps unsent work available for recovery. */
export async function sendItemJobs(
  queue: ItemQueue,
  rows: ReadonlyArray<{ item_id: string }>,
  afterSend?: (ids: Array<string>) => Promise<void>,
) {
  const limit = Math.min(rows.length, MAX_DISPATCH_ITEMS);
  for (let i = 0; i < limit; i += BATCH_SIZE) {
    const ids = rows.slice(i, i + BATCH_SIZE).map(({ item_id }) => item_id);
    await queue.sendBatch(ids.map((body) => ({ body })));
    await afterSend?.(ids);
  }
}

/** The processor must acquire this claim atomically and guard writes with its ID and expiry. */
export function createItemClaim(now: number) {
  return { id: crypto.randomUUID(), now, expiresAt: now + CLAIM_MS };
}

export type ItemClaim = ReturnType<typeof createItemClaim>;

/** Count durable claims, not queue deliveries, against the attempt limit. */
export function failureStatus(attempts: number, retryable: boolean) {
  return retryable && attempts < MAX_ATTEMPTS ? "pending" : "failed";
}

export type JobOutcome = "ack" | "retry";

/** Retry pending work and delivery failures. Never log raw errors or invalid IDs. */
export async function consumeItemJobs(
  batch: Pick<MessageBatch<unknown>, "messages">,
  processItem: (itemId: string) => Promise<JobOutcome>,
  failureMessage: string,
) {
  for (const message of batch.messages) {
    const itemId = message.body;
    if (typeof itemId !== "string" || !/^[a-f0-9]{64}$/.test(itemId)) {
      message.ack();
      continue;
    }
    try {
      if ((await processItem(itemId)) === "retry") {
        message.retry({ delaySeconds: 60 });
      } else {
        message.ack();
      }
    } catch {
      logger.warn(failureMessage, { itemId });
      message.retry({ delaySeconds: 60 });
    }
  }
}
