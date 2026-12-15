import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";

/** Dashboard JSON writes require an explicit same-origin browser request. */
export const dashboardJson = [
  createMiddleware(async (c, next) => {
    const origin = c.req.header("Origin");
    if (
      (origin !== undefined || c.req.method !== "GET") &&
      origin !== new URL(c.req.url).origin
    ) {
      return c.json({ error: "Same origin required" }, 403);
    }
    if (
      c.req.method === "POST" &&
      c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !==
        "application/json"
    ) {
      return c.json({ error: "JSON required" }, 415);
    }
    c.header("Cache-Control", "no-store");
    return next();
  }),
  bodyLimit({ maxSize: 32 * 1024 }),
] as const;
