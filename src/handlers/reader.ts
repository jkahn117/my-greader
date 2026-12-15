import { Hono } from "hono";
import {
  boolean,
  maxLength,
  minLength,
  optional,
  pipe,
  regex,
  safeParse,
  strictObject,
  string,
} from "valibot";
import { createItemStateModule } from "../feed/item-state";
import { createStreamModule } from "../feed/stream";
import { decodeContinuation } from "../lib/crypto";
import type {
  ReaderItemResponse,
  ReaderResponse,
} from "../shared/dashboard-api";
import type { Variables } from "../types/context";
import { dashboardJson } from "./dashboard-json";

export const readerHandler = new Hono<{
  Bindings: Env;
  Variables: Variables;
}>();
readerHandler.use("*", ...dashboardJson);

const continuationToken = optional(
  pipe(string(), maxLength(256), regex(/^[\w-]+$/)),
);
const readerItemId = pipe(string(), minLength(1), maxLength(128));
const readChange = strictObject({
  itemId: readerItemId,
  isRead: boolean(),
});

/** Paginate starred metadata. Bodies are loaded only for the selected Item. */
readerHandler.get("/", async (c) => {
  const token = safeParse(continuationToken, c.req.query("continuation"));
  if (!token.success) {
    return c.json({ error: "Invalid continuation" }, 400);
  }
  const value = token.output;
  const cursor = value
    ? decodeContinuation(value.padEnd(Math.ceil(value.length / 4) * 4, "="))
    : null;
  if (value && (!cursor?.itemId || !Number.isSafeInteger(cursor.publishedAt))) {
    return c.json({ error: "Invalid continuation" }, 400);
  }

  const { page, continuation } = await createStreamModule(
    c.env.DB,
  ).queryStarredPage(c.get("userId"), cursor, 10);
  const response: ReaderResponse = {
    items: page.map((item) => ({ ...item, isRead: item.isRead === 1 })),
    continuation,
  };
  return c.json(response);
});

/** Send only renderable body choices and a quiet pending state, never job diagnostics. */
readerHandler.get("/items/:itemId", async (c) => {
  const id = safeParse(readerItemId, c.req.param("itemId"));
  if (!id.success) {
    return c.json({ error: "Invalid Item ID" }, 400);
  }
  const item = await createStreamModule(c.env.DB).queryStarredItem(
    c.get("userId"),
    id.output,
  );
  if (!item) {
    return c.json({ error: "Starred Item not found" }, 404);
  }
  const response: ReaderItemResponse = {
    feedContent: item.feedContent,
    fullText: item.status === "completed" ? item.fullText : null,
    fullTextPending: item.status === "pending" || item.status === "processing",
  };
  return c.json(response);
});

readerHandler.post("/read", async (c) => {
  const parsed = safeParse(
    readChange,
    await c.req.json<unknown>().catch(() => null),
  );
  if (!parsed.success) {
    return c.json({ error: "Invalid read change" }, 400);
  }
  const { itemId, isRead } = parsed.output;
  const updated = await createItemStateModule(c.env.DB).setStarredItemRead(
    c.get("userId"),
    itemId,
    isRead,
  );
  if (!updated) {
    return c.json({ error: "Starred Item not found" }, 404);
  }
  return c.json({ isRead });
});
