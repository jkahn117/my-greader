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
import type { ReaderResponse } from "../shared/dashboard-api";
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
const readChange = strictObject({
  itemId: pipe(string(), minLength(1), maxLength(128)),
  isRead: boolean(),
});

/** Use the same starred Stream as Current, but always return the original Feed body. */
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

  const { page, continuation } = await createStreamModule(c.env.DB).queryPage({
    userId: c.get("userId"),
    scope: { type: "starred", value: null },
    excludeRead: false,
    newerThan: null,
    cursor,
    limit: 10,
  });
  const response: ReaderResponse = {
    items: page.map(({ item, feedTitle, isRead }) => ({
      id: item.id,
      title: item.title,
      feedTitle,
      publishedAt: item.publishedAt,
      author: item.author,
      url: item.url,
      content: item.content,
      isRead: isRead === 1,
    })),
  };
  if (continuation) {
    response.continuation = continuation;
  }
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
