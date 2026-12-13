import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getDb } from "../lib/db";
import { and, count, desc, eq, gte, lt, sql } from "drizzle-orm";
import {
  summarySettings,
  summaryRules,
  itemSummaries as jobs,
  items,
} from "../db/schema";
import {
  pipe,
  string,
  trim,
  maxLength,
  regex,
  transform,
  check,
  maxBytes,
  strictObject,
  boolean,
  number,
  safeInteger,
  minValue,
  nonEmpty,
  nullable,
  safeParse,
} from "valibot";
import { articleUrl } from "../feed/summaries";
import { summaryModels, promptBytes } from "../shared/summary-settings";
import type { SummaryConfiguration } from "../shared/summary-settings";
import type { Variables } from "../types/context";

const hostname = pipe(
  string(),
  trim(),
  maxLength(254),
  regex(/^[a-z0-9.-]+$/i),
  transform((value) => value.toLowerCase().replace(/\.$/, "")),
  maxLength(253),
  regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/),
  check((value) => articleUrl(`https://${value}`)?.hostname === value),
);
const prompt = pipe(
  string(),
  trim(),
  maxBytes(promptBytes),
  check((value) => !value.includes("\0")),
);
const settings = strictObject({
  enabled: boolean(),
  model: string(),
  dailyLimit: pipe(number(), safeInteger(), minValue(0)),
  defaultPrompt: pipe(prompt, nonEmpty()),
});
const rule = strictObject({
  hostname,
  previous: nullable(hostname),
  enabled: boolean(),
  promptExtension: prompt,
});

export const summaryHandler = new Hono<{
  Bindings: Env;
  Variables: Variables;
}>();
summaryHandler.use("*", async (c, next) => {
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
});
summaryHandler.use("*", bodyLimit({ maxSize: 32 * 1024 }));

/** Read both projections at the same D1 snapshot. */
async function configuration(env: Env): Promise<SummaryConfiguration> {
  const database = getDb(env.DB);
  const now = new Date();
  const start = now.setUTCHours(0, 0, 0, 0);
  const end = now.setUTCDate(now.getUTCDate() + 1);
  const time = sql<number>`coalesce(${jobs.completedAt},${jobs.reservedAt},${jobs.createdAt})`;
  // A retry can finish today against yesterday's reservation. Count each by its own clock.
  const [[row], domains, usage, outcomes, activity] = await database.batch([
    database.select().from(summarySettings),
    database.select().from(summaryRules).orderBy(summaryRules.hostname),
    database
      .select({ hostname: jobs.hostname, n: count() })
      .from(jobs)
      .where(and(gte(jobs.reservedAt, start), lt(jobs.reservedAt, end)))
      .groupBy(jobs.hostname),
    database
      .select({ status: jobs.status, n: count() })
      .from(jobs)
      .where(and(gte(jobs.completedAt, start), lt(jobs.completedAt, end)))
      .groupBy(jobs.status),
    database
      .select({
        itemId: jobs.itemId,
        title: sql<string | null>`substr(${items.title},1,200)`,
        hostname: jobs.hostname,
        model: jobs.model,
        status: jobs.status,
        time,
        diagnostic: jobs.diagnostic,
        promptTokens: jobs.promptTokens,
        completionTokens: jobs.completionTokens,
      })
      .from(jobs)
      .innerJoin(items, eq(items.id, jobs.itemId))
      .orderBy(desc(time), desc(jobs.itemId))
      .limit(20),
  ]);
  const used = new Map(usage.map((row) => [row.hostname, row.n]));
  const totals = new Map(outcomes.map((row) => [row.status, row.n]));
  return {
    models: summaryModels(env.AI_SUMMARY_MODELS),
    activity,
    today: {
      used: usage.reduce((sum, row) => sum + row.n, 0),
      completed: totals.get("completed") ?? 0,
      failed: totals.get("failed") ?? 0,
      skipped: totals.get("skipped") ?? 0,
    },
    settings: {
      model: row.model,
      dailyLimit: row.dailyLimit,
      defaultPrompt: row.defaultPrompt,
      enabled: !!row.enabled,
    },
    rules: domains.map(({ hostname, promptExtension, enabled }) => ({
      hostname,
      used: used.get(hostname) ?? 0,
      promptExtension,
      enabled: !!enabled,
    })),
  };
}

summaryHandler.get("/", async (c) => c.json(await configuration(c.env)));

// Check combined UTF-8 size in the write itself, including the two separating newlines.
summaryHandler.post("/", async (c) => {
  const parsed = safeParse(
    settings,
    await c.req.json<unknown>().catch(() => null),
  );
  if (
    !parsed.success ||
    !summaryModels(c.env.AI_SUMMARY_MODELS).includes(parsed.output.model)
  ) {
    return c.json({ error: "Invalid settings" }, 400);
  }
  const { enabled, model, defaultPrompt, dailyLimit } = parsed.output;
  const result =
    await c.env.DB.prepare(`UPDATE summary_settings SET enabled=?,model=?,default_prompt=?,daily_limit=?,updated_at=? WHERE id=1
    AND NOT EXISTS (SELECT 1 FROM summary_rules WHERE prompt_extension != '' AND length(CAST(prompt_extension AS BLOB))+2+length(CAST(? AS BLOB))>?)`)
      .bind(
        Number(enabled),
        model,
        defaultPrompt,
        dailyLimit,
        Date.now(),
        defaultPrompt,
        promptBytes,
      )
      .run();
  if (!result.meta.changes) {
    return c.json({ error: "Combined prompt too long" }, 422);
  }
  return c.json({ saved: true });
});

summaryHandler.post("/rules", async (c) => {
  const parsed = safeParse(rule, await c.req.json<unknown>().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Invalid domain rule" }, 400);
  }
  const { hostname: host, previous, enabled, promptExtension } = parsed.output;
  const now = Date.now();
  const room =
    promptBytes -
    (promptExtension
      ? new TextEncoder().encode(promptExtension).length + 2
      : 0);
  const fits =
    "(SELECT length(CAST(default_prompt AS BLOB)) FROM summary_settings WHERE id=1) <= ?";
  const db = c.env.DB;
  const write =
    previous === null
      ? db
          .prepare(
            `INSERT INTO summary_rules (hostname,enabled,prompt_extension,created_at,updated_at) SELECT ?,?,?,?,? WHERE ${fits} ON CONFLICT(hostname) DO NOTHING`,
          )
          .bind(host, Number(enabled), promptExtension, now, now, room)
      : db
          .prepare(
            `UPDATE OR IGNORE summary_rules SET hostname=?,enabled=?,prompt_extension=?,updated_at=? WHERE hostname=? AND ${fits}`,
          )
          .bind(host, Number(enabled), promptExtension, now, previous, room);
  const result = await write.run();
  if (!result.meta.changes) {
    const size = await db
      .prepare(
        "SELECT length(CAST(default_prompt AS BLOB)) AS size FROM summary_settings WHERE id=1",
      )
      .first<number>("size");
    if (size !== null && size > room) {
      return c.json({ error: "Combined prompt too long" }, 422);
    }
    return c.json({ error: "Duplicate or missing rule" }, 409);
  }
  return c.json({ saved: true });
});

/** Coverage reflects current rules, not whether historical Items were eligible. */
export async function coverage(db: D1Database, feedId: string) {
  const recent = await db
    .prepare(
      "SELECT url FROM items WHERE feed_id=? ORDER BY fetched_at DESC, published_at DESC,id DESC LIMIT 50",
    )
    .bind(feedId)
    .all<{ url: string | null }>();
  const hosts = new Set(
    recent.results.map((row) =>
      articleUrl(row.url)?.hostname.replace(/\.$/, ""),
    ),
  );
  hosts.delete(undefined);
  if (!hosts.size) {
    return [];
  }
  const rules = await db
    .prepare(
      "SELECT hostname,enabled FROM summary_rules WHERE hostname IN (SELECT value FROM json_each(?)) ORDER BY hostname",
    )
    .bind(JSON.stringify([...hosts]))
    .all<{ hostname: string; enabled: number }>();
  return rules.results.map((row) => ({ ...row, enabled: !!row.enabled }));
}
