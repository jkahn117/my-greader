import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import worker from "../src/index";

const origin = "https://reader.example.org";
const settings = {
  enabled: true,
  model: "@cf/test/alternate",
  defaultPrompt: "Explain.",
  dailyLimit: 7,
};
const rule = {
  previous: null,
  hostname: " Blog.Cloudflare.COM. ",
  enabled: true,
  promptExtension: "  Example.  ",
};

async function request(
  path: string,
  body?: unknown,
  headers: Record<string, string> = {
    Origin: origin,
    "Content-Type": "application/json",
  },
) {
  const ctx = createExecutionContext();
  const result = await worker.fetch(
    new Request(`${origin}/app/api/summaries${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: JSON.stringify(body),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return result;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM summary_rules");
  await env.DB.exec(
    "UPDATE summary_settings SET enabled=0,default_prompt='Original'",
  );
});

it("requires an exact Origin and JSON on writes, without allowing foreign reads", async () => {
  for (const headers of [
    { Origin: origin + ".other.org" },
    { Origin: "null" },
    { Origin: "http://reader.example.org" },
  ]) {
    expect((await request("", undefined, headers)).status).toBe(403);
    expect((await request("/rules", rule, headers)).status).toBe(403);
  }
  expect(
    (await request("", settings, { "Content-Type": "application/json" }))
      .status,
  ).toBe(403);
  expect((await request("", settings, { Origin: origin })).status).toBe(415);
  expect(
    (await request("", { ...settings, defaultPrompt: "x".repeat(34_000) }))
      .status,
  ).toBe(413);
  expect(await (await request("")).json()).toMatchObject({
    settings: { enabled: false },
    rules: [],
  });
});

it.each([
  { dailyLimit: -1 },
  { dailyLimit: 1.5 },
  { dailyLimit: "7" },
  { enabled: 1 },
  { model: "not supported" },
  { model: "@cf/test/unlisted" },
  { model: "anthropic/claude-unlisted" },
  { model: "@cf/meta/llama-3.1-8b-instruct-fp8" },
  { model: "@cf/meta/llama-3.2-3b-instruct" },
  { gateway: "override" },
  { defaultPrompt: "  " },
  { defaultPrompt: "🌍".repeat(1001) },
])("rejects invalid settings %#", async (change) => {
  expect((await request("", { ...settings, ...change })).status).toBe(400);
});

it.each([
  "https://example.org",
  "*.example.org",
  "example.org:443",
  "host",
  "example..org",
  "a-.org",
  "127.0.0.1",
  "[::1]",
  "user@host.org",
  "blog.example.org/path",
])("rejects %s as a rule", async (hostname) => {
  expect((await request("/rules", { ...rule, hostname })).status).toBe(400);
});

it("persists normalized rules, prevents duplicate edits, and checks both sides of the combined byte limit", async () => {
  expect((await request("", settings)).status).toBe(200);
  expect((await request("/rules", rule)).status).toBe(200);
  const host = "blog.cloudflare.com";
  expect((await request("/rules", { ...rule, hostname: host })).status).toBe(
    409,
  );
  expect(
    (await request("/rules", { ...rule, hostname: "flaviocopes.com" })).status,
  ).toBe(200);
  expect(
    (await request("/rules", { ...rule, previous: "flaviocopes.com" })).status,
  ).toBe(409);
  expect(
    (await request("", { ...settings, defaultPrompt: "é".repeat(1996) }))
      .status,
  ).toBe(422);
  expect(
    (
      await request("/rules", {
        ...rule,
        previous: host,
        promptExtension: "é".repeat(1996),
      })
    ).status,
  ).toBe(422);
  const edited = {
    hostname: "articles.example.com",
    enabled: false,
    promptExtension: "Short.",
  };
  expect((await request("/rules", { ...edited, previous: host })).status).toBe(
    200,
  );
  expect(await (await request("")).json()).toEqual({
    models: [
      "@cf/test/default",
      "@cf/test/alternate",
      "anthropic/claude-haiku-4.5",
    ],
    today: { used: 0, completed: 0, failed: 0, skipped: 0 },
    activity: [],
    settings,
    rules: [
      { ...edited, used: 0 },
      {
        used: 0,
        hostname: "flaviocopes.com",
        enabled: true,
        promptExtension: "Example.",
      },
    ],
  });
});
