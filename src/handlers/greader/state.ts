import { Hono } from "hono";
import {
  array,
  minLength,
  number,
  object,
  optional,
  pipe,
  safeParse,
  string,
  transform,
  union,
} from "valibot";
import { analyticsEnabled, createMetrics } from "../../lib/metrics";
import { normalizeItemId } from "../../lib/crypto";
import { scheduleFullText } from "../../feed/full-text-scheduling";
import { createItemStateModule } from "../../feed/item-state";
import type { ItemStateUpdate } from "../../feed/item-state";
import { parseStreamId } from "./helpers";
import type { Variables } from "./helpers";

const state = new Hono<{ Bindings: Env; Variables: Variables }>();

// ---------------------------------------------------------------------------
// POST /reader/api/0/edit-tag
// ---------------------------------------------------------------------------
// Marks individual items as read/unread or starred/unstarred.

const editTagSchema = object({
  // `i` may appear multiple times — parsed with { all: true }
  i: union([string(), array(string())]),
  a: optional(string()), // add tag
  r: optional(string()), // remove tag
});

state.post("/reader/api/0/edit-tag", async (c) => {
  const logger = c.var.log;

  const metrics = createMetrics(
    c.env.ANALYTICS,
    analyticsEnabled(c.env.ANALYTICS_ENABLED),
    c.var.log.requestId,
  );

  const userId = c.get("userId");

  const body = await c.req.parseBody({ all: true });
  const addTags = Array.isArray(body.a) ? body.a : [body.a];
  if (addTags.includes("user/-/state/com.google/starred")) {
    logger.info("edit-tag: save requested", {
      saveRequested: true,
      addTagCount: addTags.length,
    });
  }
  const parsed = safeParse(editTagSchema, body);

  if (!parsed.success) {
    return c.text("Error", 400);
  }

  const { a, r, i } = parsed.output;

  // Collect item IDs — may be a single string or array
  const rawIds = Array.isArray(i) ? i : [i];

  const itemIds = rawIds.filter(Boolean).map(normalizeItemId);

  if (itemIds.length === 0) {
    return c.text("Error", 400);
  }

  interface TagUpdates {
    isRead?: number;
    isStarred?: number;
  }

  const updates: TagUpdates = {};
  const addTag = a ?? "";
  const removeTag = r ?? "";

  if (addTag === "user/-/state/com.google/read") {
    updates.isRead = 1;
  }

  if (removeTag === "user/-/state/com.google/read") {
    updates.isRead = 0;
  }

  if (addTag === "user/-/state/com.google/starred") {
    updates.isStarred = 1;
  }

  if (removeTag === "user/-/state/com.google/starred") {
    updates.isStarred = 0;
  }

  if (Object.keys(updates).length === 0) {
    logger.debug("edit-tag: no recognised tag operation");

    return c.text("OK");
  }

  const changes: ItemStateUpdate = {};

  if (updates.isRead !== undefined) {
    changes.isRead = updates.isRead === 1;
  }

  if (updates.isStarred !== undefined) {
    changes.isStarred = updates.isStarred === 1;
  }

  const changedItems = await createItemStateModule(c.env.DB).update({
    userId,
    itemIds,
    changes,
  });

  if (changes.isStarred && changedItems.length > 0) {
    c.executionCtx.waitUntil(
      scheduleFullText(
        c.env.DB,
        c.env.FULL_TEXT_QUEUE,
        changedItems.map(({ itemId }) => itemId),
      ).catch(() => {
        logger.warn("Full-text scheduling failed; will retry next cycle", {
          matchedCount: changedItems.length,
        });
      }),
    );
  }

  if (updates.isRead === 1) {
    for (const item of changedItems) {
      metrics.recordRead({
        userId,
        articleId: item.itemId,
        feedId: item.feedId,
      });
    }
  }

  logger.info("edit-tag", {
    requestedCount: itemIds.length,
    changedCount: changedItems.length,
    changes,
  });
  c.executionCtx.waitUntil(metrics.flush());

  return c.text("OK");
});

// ---------------------------------------------------------------------------
// POST /reader/api/0/mark-all-as-read
// ---------------------------------------------------------------------------

const markAllReadSchema = object({
  s: pipe(string(), minLength(1)),
  ts: optional(pipe(string(), transform(Number), number())),
});

state.post("/reader/api/0/mark-all-as-read", async (c) => {
  const logger = c.var.log;

  const userId = c.get("userId");

  const body = await c.req.parseBody();
  const parsed = safeParse(markAllReadSchema, body);

  if (!parsed.success) {
    return c.text("Error", 400);
  }

  const { s, ts } = parsed.output;
  const scope = parseStreamId(s);

  // GReader timestamps use microseconds while Item timestamps use milliseconds.
  const cutoffMs = ts ? Math.floor(ts / 1000) : null;

  const count = await createItemStateModule(c.env.DB).markAllRead({
    userId,
    scope,
    before: cutoffMs,
  });

  logger.info("mark-all-as-read", { streamType: scope.type, count });

  return c.text("OK");
});

export { state };
