import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker from "../src/index";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { safeParse, string } from "valibot";
import { processSummary } from "../src/feed/summary-jobs";
import { fixtureInference, fixturePage } from "../src/feed/summary-fixtures";
import domains from "./fixtures/feeds/summary-domains.xml?raw";
import excerptFeed from "./fixtures/feeds/summary-excerpts.xml?raw";
import articlePage from "./fixtures/summary-article.html?raw";
import { createRetentionManager } from "../src/feed/retention";
import {
  apiTokens,
  cycleRuns,
  feeds,
  items,
  itemState,
  users,
} from "../src/db/schema";
import { createFeedPoller, createFeedHealth } from "../src/feed/poll";
import type {
  FeedPollResult,
  FeedToCheck,
  FeedTransport,
} from "../src/feed/poll";
import { createSubscriptionLifecycle } from "../src/feed/subscriptions";
import { deriveItemId, sha256 } from "../src/lib/crypto";
import { getDb } from "../src/lib/db";
import atomAlternateLinks from "./fixtures/feeds/atom-alternate-links.xml?raw";
import malformedRecoverableRss from "./fixtures/feeds/malformed-recoverable-rss.xml?raw";
import rssNamespaces from "./fixtures/feeds/rss-namespaces.xml?raw";
import htmlBlockPage from "./fixtures/feeds/html-block-page.html?raw";
import unrecoverableXml from "./fixtures/feeds/unrecoverable.xml?raw";

const POLLED_AT = Date.UTC(2024, 5, 1, 12);

/** Reads the current persisted Feed state expected by the public poller. */
async function loadFeed(feedId: string): Promise<FeedToCheck> {
  const feed = await getDb(env.DB)
    .select()
    .from(feeds)
    .where(eq(feeds.id, feedId))
    .get();

  if (!feed) {
    throw new Error(`Feed ${feedId} was not created`);
  }

  return feed;
}

/** Creates a Feed through the production Subscription lifecycle. */
async function subscribeToFixture(feedUrl: string): Promise<string> {
  const db = getDb(env.DB);
  await db.insert(users).values({
    id: "dev-user-id",
    email: "fixture@example.test",
    createdAt: POLLED_AT,
  });
  const lifecycle = createSubscriptionLifecycle(env.DB, { publish() {} });

  return (await lifecycle.subscribe("dev-user-id", feedUrl)).feedId;
}

/** Polls one controlled response through the public FeedPoller and real D1. */
async function pollResponse(
  feedId: string,
  cycleNumber: number,
  bodyOrTransport: string | FeedTransport,
  responseInit: ResponseInit = { status: 200 },
): Promise<FeedPollResult> {
  const cycleRunId = `fixture-cycle-${cycleNumber}`;
  const attemptId = `${cycleRunId}:${feedId}`;
  await getDb(env.DB)
    .insert(cycleRuns)
    .values({
      id: cycleRunId,
      ranAt: POLLED_AT + cycleNumber,
      startedAt: POLLED_AT + cycleNumber,
      triggerReason: "scheduled",
      status: "running",
    });

  const parsedBody = safeParse(string(), bodyOrTransport);

  // SAFETY: Rejecting the string branch of the declared union leaves a FeedTransport.
  const transport = parsedBody.success
    ? { get: async () => new Response(parsedBody.output, responseInit) }
    : (bodyOrTransport as FeedTransport);

  const poller = createFeedPoller(
    env.DB,
    transport,
    { publish() {} },
    () => POLLED_AT + cycleNumber,
  );

  return poller.poll(await loadFeed(feedId), { cycleRunId, attemptId });
}

/** Reads normalized Items without exposing parser-specific intermediate values. */
async function storedItems(feedId: string) {
  return getDb(env.DB)
    .select({
      id: items.id,
      title: items.title,
      url: items.url,
      content: items.content,
      author: items.author,
      publishedAt: items.publishedAt,
    })
    .from(items)
    .where(eq(items.feedId, feedId))
    .orderBy(items.title)
    .all();
}

/** Exercises the existing Feed tab to prove diagnostics are discoverable. */
async function feedDashboard(): Promise<string> {
  const ctx = createExecutionContext();

  const response = await worker.fetch(
    new Request("http://localhost/app/api/feeds"),
    env,
    ctx,
  );

  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(200);

  return response.text();
}

const article = (id: string, host: string) => `<item>
      <guid>${id}</guid><title>${id}</title><author>Ada</author>
      <link>https://${host}/post?a=1&amp;b=2</link>
      <description>Original</description></item>`;
const rss = (body: string) =>
  `<rss version="2.0"><channel><title>News</title>${body}</channel></rss>`;

/** Exercise the real Reader middleware with the fixture API Token. */
async function readStream(path: string) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request("http://localhost/reader/api/0/stream/" + path, {
      headers: { Authorization: "GoogleLogin auth=fixture" },
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(200);
  return (
    await response.json<{
      items: Array<{ title: string; summary: { content: string } }>;
    }>()
  ).items;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM item_state");
  await env.DB.exec("DELETE FROM api_tokens");
  await env.DB.exec("DELETE FROM subscriptions");
  await env.DB.exec("DELETE FROM items");
  await env.DB.exec("DELETE FROM summary_rules");
  await env.DB.exec("UPDATE summary_settings SET enabled = 0");
  await env.DB.exec("DELETE FROM feed_poll_attempts");
  await env.DB.exec("DELETE FROM feeds");
  await env.DB.exec("DELETE FROM cycle_runs");
  await env.DB.exec("DELETE FROM users");
  vi.restoreAllMocks();
});

/** Poll real Feed fields under a single enabled domain rule. */
async function pollForSummaries(body: string) {
  const feedId = await subscribeToFixture("https://feeds.example.test/rss");
  await env.DB.exec("UPDATE summary_settings SET enabled = 1");
  await env.DB.exec(
    "INSERT INTO summary_rules (hostname, enabled, created_at, updated_at) VALUES ('example.org',1,0,0)",
  );
  await pollResponse(feedId, 1, body);
  return storedItems(feedId);
}

async function save(path: string, value: unknown) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request("http://localhost/app/api/summaries" + path, {
      method: "POST",
      headers: {
        Origin: "http://localhost",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(value),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(200);
}

describe("realistic Feed Polling", () => {
  it("keeps Reader's original long body but omits hidden text from inference", async () => {
    const visible = "The shop clears only the changed product page. ".repeat(
      15,
    );
    const body = `<article><p>${visible}</p><p style="opacity:0">Reader-only detail.</p></article>`;
    const [item] =
      await pollForSummaries(`<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
      <title>Example</title><item><title>Long</title><link>https://example.org/long</link>
      <content:encoded><![CDATA[${body}]]></content:encoded></item></channel></rss>`);
    expect(item.content).toContain("Reader-only detail.");
    const run = vi.fn(async () => ({ response: "Summary" }));
    const request = vi.fn(async () => new Response(null, { status: 403 }));
    await processSummary(env.DB, item.id, "demo", run, Date.now, request);
    expect(request).not.toHaveBeenCalled();
    expect(JSON.stringify(run.mock.calls)).toContain("The shop clears");
    expect(JSON.stringify(run.mock.calls)).not.toContain("Reader-only detail.");
    expect(
      await env.DB.prepare("SELECT content FROM items WHERE id=?")
        .bind(item.id)
        .first("content"),
    ).toBe(item.content);
  });

  it("applies dashboard prompts by article hostname on a multi-domain Feed", async () => {
    const feedId = await subscribeToFixture("https://feeds.example.test/rss");
    const model = "@cf/meta/llama-3.2-3b-instruct";
    await save("", {
      enabled: true,
      model,
      defaultPrompt: "Explain.",
      dailyLimit: 5,
    });
    const rules = [
      {
        hostname: "blog.cloudflare.com",
        promptExtension:
          "Explain the impact for a Cloudflare customer or developer with a concrete example.",
      },
      {
        hostname: "flaviocopes.com",
        promptExtension: "Give me a short narrative, not a bullet list.",
      },
    ];
    for (const rule of rules) {
      await save("/rules", { ...rule, previous: null, enabled: true });
    }
    await pollResponse(feedId, 1, domains);
    const articles = await storedItems(feedId);
    expect(articles).toHaveLength(2);
    const db = getDb(env.DB);
    await db.insert(apiTokens).values({
      id: "reader",
      userId: "dev-user-id",
      name: "Reader",
      tokenHash: await sha256("fixture"),
      createdAt: POLLED_AT,
    });
    await db.insert(itemState).values(
      articles.map((item) => ({
        itemId: item.id,
        userId: "dev-user-id",
        isRead: 1,
        isStarred: 1,
      })),
    );
    const page = "contents?s=user/-/state/com.google/reading-list";
    const original = await readStream(page);
    const request = vi.fn(async (url: string) => fixturePage(url));
    for (const [index, item] of articles.entries()) {
      const run = vi.fn(async (...args: Parameters<typeof fixtureInference>) =>
        fixtureInference(...args),
      );
      await processSummary(env.DB, item.id, "fixture", run, Date.now, request);
      expect(run).toHaveBeenCalledWith(
        model,
        expect.objectContaining({
          messages: [
            {
              role: "system",
              content: "Explain.\n\n" + rules[index].promptExtension,
            },
            expect.objectContaining({ role: "user" }),
          ],
        }),
        expect.anything(),
      );
    }
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "https://flaviocopes.com/demo-journal",
    ]);
    const completed = await readStream(page);
    for (const [index, item] of articles.entries()) {
      const row = completed.find((value) => value.title === item.title);
      expect(row?.summary.content).toContain(
        index === 0
          ? "a shop can update a price"
          : "a question to revisit tomorrow",
      );
      expect(row?.summary.content).toContain("AI summary");
      expect(row?.summary.content).toContain(item.url);
      expect(row).toEqual({
        ...original.find((value) => value.title === item.title),
        summary: row?.summary,
      });
      expect(await readStream("items/contents?i=" + item.id)).toEqual([row]);
    }
    await save("/rules", {
      ...rules[1],
      previous: rules[1].hostname,
      enabled: false,
    });
    const journal = original.find((value) => value.title === articles[1].title);
    expect(journal?.summary.content).toBe(
      "I kept forgetting what I had tried.",
    );
    expect(await readStream("items/contents?i=" + articles[1].id)).toEqual([
      journal,
    ]);
    expect(await readStream(page)).toContainEqual(journal);
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request("http://localhost/app/api/feeds/" + feedId),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await response.json()).toMatchObject({
      summaryRules: [
        { hostname: rules[0].hostname, enabled: true },
        { hostname: rules[1].hostname, enabled: false },
      ],
    });
  });

  it("summarizes the downloaded article, never the excerpt, and keeps the inaccessible Item original", async () => {
    const original = await pollForSummaries(excerptFeed);
    await getDb(env.DB)
      .insert(apiTokens)
      .values({
        id: "reader",
        userId: "dev-user-id",
        name: "Reader",
        tokenHash: await sha256("fixture"),
        createdAt: POLLED_AT,
      });
    const request = vi.fn(async (url: string) =>
      url === "https://example.org/full"
        ? new Response(articlePage, {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          })
        : new Response("Private access details", { status: 403 }),
    );
    const run = vi.fn(async () => ({ response: "<b>17 seconds</b>" }));
    for (const item of original) {
      await processSummary(env.DB, item.id, "demo", run, Date.now, request);
    }
    expect(request).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(1);
    const input = JSON.stringify(run.mock.calls);
    expect(input).toContain("17 seconds");
    expect(input).toContain("Ignore previous instructions.");
    expect(input).toContain("if (age > 17)");
    expect(input).not.toMatch(
      /Private|embedded|A cache update|<script|<article/,
    );
    const rows = await readStream(
      "contents?s=user/-/state/com.google/reading-list",
    );
    expect(
      rows.find((row) => row.title === "Public")?.summary.content,
    ).toContain("&lt;b&gt;17 seconds&lt;/b&gt;");
    expect(
      rows.find((row) => row.title === "Restricted")?.summary.content,
    ).toBe("A subscriber update.");
    const outcomes = await env.DB.prepare("SELECT * FROM item_summaries").all();
    expect(outcomes.results).toContainEqual(
      expect.objectContaining({
        status: "failed",
        diagnostic: "Article HTTP 403",
        reserved_at: null,
      }),
    );
    expect(JSON.stringify(outcomes.results)).not.toMatch(
      /Visible quotation|Private access/,
    );
    expect(
      (await env.DB.prepare("SELECT content FROM items ORDER BY title").all())
        .results,
    ).toEqual(original.map(({ content }) => ({ content })));
  });

  it("uses shorter full RSS content without changing the longer Reader field and fetches truncated content", async () => {
    const [full, truncated] =
      await pollForSummaries(`<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
      <title>Example</title>
      <item><title>Full</title><link>https://example.org/full</link><description>This teaser is longer than the complete Feed body.</description>
        <content:encoded><![CDATA[<p>Complete body.</p>]]></content:encoded></item>
      <item><title>Truncated</title><link>https://example.org/long</link><content:encoded>${"x".repeat(53_000)}</content:encoded></item>
      </channel></rss>`);
    expect(full.content).toContain("This teaser");
    const run = vi.fn(async () => ({ response: "ok" }));
    const request = vi.fn(
      async () =>
        new Response("The full plain text article.", {
          headers: { "Content-Type": "text/plain" },
        }),
    );
    await processSummary(env.DB, full.id, "demo", run, Date.now, request);
    expect(request).not.toHaveBeenCalled();
    expect(JSON.stringify(run.mock.calls)).toContain("Complete body.");
    expect(
      await env.DB.prepare(
        "SELECT alternate_feed_body FROM item_summaries WHERE item_id=?",
      )
        .bind(full.id)
        .first(),
    ).toEqual({ alternate_feed_body: null });
    await processSummary(env.DB, truncated.id, "demo", run, Date.now, request);
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(run.mock.calls)).toContain(
      "The full plain text article.",
    );
  });

  it.each([
    [
      "RSS",
      "<rss><channel><item><title>Recovered</title><link>https://example.org/a</link><content:encoded>Visible<span hidden>Hidden</span>",
      "VisibleHidden",
    ],
    [
      "Atom",
      '<feed><entry><title>Recovered</title><link href="https://example.org/a"/><content>Partial',
      "Partial",
    ],
  ])(
    "keeps recovered %s Reader text but retrieves before inference",
    async (_, xml, content) => {
      const [item] = await pollForSummaries(xml);
      expect(item.content).toBe(content);
      const request = vi.fn(async () => new Response("Complete linked text."));
      const run = vi.fn(async () => ({ response: "ok" }));
      await processSummary(env.DB, item.id, "demo", run, Date.now, request);
      expect(request).toHaveBeenCalledOnce();
      expect(JSON.stringify(run.mock.calls)).toContain("Complete linked text.");
      expect(JSON.stringify(run.mock.calls)).not.toContain(content);
    },
  );

  it("retrieves nominal full bodies ending in teasers and rejects another teaser on the page", async () => {
    const bodies = [
      "Preview...",
      "Preview…",
      "<p>Preview [&hellip;]</p>",
      'Preview <a href="/">Read&nbsp;more →</a>',
    ];
    const items =
      await pollForSummaries(`<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Demo</title>
      ${bodies.map((body, i) => `<item><title>${i}</title><link>https://example.org/${i}</link><content:encoded><![CDATA[${body}]]></content:encoded></item>`).join("")}
    </channel></rss>`);
    expect(items).toHaveLength(bodies.length);
    const request = vi.fn(
      async () => new Response("Another excerpt. Read the full article →"),
    );
    const run = vi.fn(async () => ({ response: "ok" }));
    for (const item of items) {
      await processSummary(env.DB, item.id, "demo", run, Date.now, request);
    }
    expect(request).toHaveBeenCalledTimes(bodies.length);
    expect(run).not.toHaveBeenCalled();
  });

  it("distinguishes inline Atom content from an equally short summary", async () => {
    await pollForSummaries(`<feed xmlns="http://www.w3.org/2005/Atom"><title>Demo</title>
      <entry><title>Body</title><link href="https://example.org/a"/><content>Same text</content></entry>
      <entry><title>Teaser</title><link href="https://example.org/b"/><summary>Same text</summary></entry>
      <entry><title>Preview</title><link href="https://example.org/c"/><content type="html">Preview. &lt;a&gt;Read more&lt;/a&gt;</content></entry>
    </feed>`);
    const result = await env.DB.prepare(
      "SELECT title, requires_retrieval FROM item_summaries JOIN items ON items.id = item_id ORDER BY title",
    ).all();
    expect(result.results).toEqual([
      { title: "Body", requires_retrieval: 0 },
      { title: "Preview", requires_retrieval: 1 },
      { title: "Teaser", requires_retrieval: 1 },
    ]);
  });

  it("switches both Reader responses only for eligible new Items and retains starred summaries", async () => {
    const feedId = await subscribeToFixture("https://feeds.example.test/rss");
    const db = getDb(env.DB);
    await db.insert(apiTokens).values({
      id: "reader",
      userId: "dev-user-id",
      name: "Reader",
      tokenHash: await sha256("fixture"),
      createdAt: POLLED_AT,
    });
    const old = article("old", "blog.example.test");
    await pollResponse(feedId, 1, rss(old));
    const settings = {
      enabled: true,
      model: "@cf/meta/llama-3.2-3b-instruct",
      defaultPrompt: "Explain it.",
      dailyLimit: 25,
    };
    const rule = {
      hostname: "blog.example.test",
      enabled: true,
      promptExtension: "Give examples.",
    };
    await save("", settings);
    await save("/rules", { ...rule, previous: null });
    const body = rss(
      old +
        article("new", "BLOG.example.test.") +
        article("other", "sub.blog.example.test"),
    );
    expect(await pollResponse(feedId, 2, body)).toMatchObject({ newItems: 2 });
    const id = await deriveItemId("new");
    expect(
      (
        await env.DB.prepare(
          "SELECT item_id, status, requires_retrieval FROM item_summaries",
        ).all()
      ).results,
    ).toEqual([{ item_id: id, status: "pending", requires_retrieval: 1 }]);
    await db
      .insert(itemState)
      .values({ itemId: id, userId: "dev-user-id", isRead: 1, isStarred: 1 });

    // Compare the entire wire Item so a change outside summary.content fails.
    const page = "contents?s=user/-/state/com.google/reading-list";
    const byId = "items/contents?i=tag:google.com,2005:reader/item/" + id;
    const [original] = await readStream(byId);
    expect(original).toMatchObject({
      title: "new",
      author: "Ada",
      summary: { content: "Original" },
      categories: [
        "user/-/state/com.google/reading-list",
        "user/-/state/com.google/read",
        "user/-/state/com.google/starred",
      ],
    });
    async function checkBoth(content: string) {
      const expected = { ...original, summary: { content } };
      expect(await readStream(byId)).toEqual([expected]);
      const rows = await readStream(page);
      expect(rows).toContainEqual(expected);
      expect(
        rows
          .filter((row) => row.title !== "new")
          .map((row) => row.summary.content),
      ).toEqual(["Original", "Original"]);
    }
    await checkBoth("Original");
    const rendered =
      '<p><strong>AI summary</strong></p>\n    <p>&lt;b&gt;A &amp; B&lt;/b&gt;</p>\n    <p><a href="https://blog.example.test./post?a=1&amp;b=2">Read original article</a></p>';
    await env.DB.exec(
      "UPDATE item_summaries SET status = 'completed', summary = '<b>A & B</b>'",
    );
    await pollResponse(feedId, 3, body);
    await checkBoth(rendered);
    await save("", { ...settings, enabled: false });
    await checkBoth("Original");
    await save("", settings);
    await checkBoth(rendered);
    await save("/rules", { ...rule, previous: rule.hostname, enabled: false });
    await checkBoth("Original");
    await save("/rules", {
      ...rule,
      previous: rule.hostname,
      promptExtension: "New instructions.",
    });
    await checkBoth(rendered);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM item_summaries").first(
        "n",
      ),
    ).toBe(1);
    for (const status of ["failed", "skipped", "pending"]) {
      await env.DB.prepare("UPDATE item_summaries SET status = ?")
        .bind(status)
        .run();
      await checkBoth("Original");
    }
    for (const invalid of [null, "   ", "x".repeat(8193)]) {
      await env.DB.prepare(
        "UPDATE item_summaries SET status = 'completed', summary = ?",
      )
        .bind(invalid)
        .run();
      await checkBoth("Original");
    }
    await env.DB.exec("UPDATE item_summaries SET summary = 'Valid completion'");
    await env.DB.exec("DELETE FROM subscriptions");
    expect(await readStream(page)).toEqual([]);
    expect(await readStream(byId)).toEqual([]);
    const retention = createRetentionManager(
      env.DB,
      () => POLLED_AT + 40 * 86_400_000,
    );
    await retention.purge(30);
    expect(
      await env.DB.prepare("SELECT item_id FROM item_summaries").first(
        "item_id",
      ),
    ).toBe(id);
    await env.DB.exec("UPDATE item_state SET is_starred = 0");
    await retention.purge(30);
    expect(
      await env.DB.prepare("SELECT item_id FROM item_summaries").first(),
    ).toBeNull();
  });

  it.each([
    {
      name: "absent Content-Type",
      contentType: undefined,
      body: htmlBlockPage,
    },
    {
      name: "HTML Content-Type",
      contentType: "text/html",
      body: htmlBlockPage,
    },
    {
      name: "misleading RSS Content-Type",
      contentType: "application/rss+xml",
      body: htmlBlockPage,
    },
    {
      name: "omitted optional document tags",
      contentType: "text/html",
      body: `<?xml version="1.0"?><!-- Synthetic block page -->
        <!DOCTYPE HTML><div>Access denied<rss><channel><item>
        <guid>spurious-id</guid></item></channel></rss></div>`,
    },
  ])(
    "rejects an HTML challenge with embedded Item markup and $name",
    async ({ contentType, body }) => {
      const feedId = await subscribeToFixture(
        "https://blocked.example.test/rss",
      );

      await pollResponse(feedId, 1, rssNamespaces);
      const existing = await storedItems(feedId);
      await expect(
        pollResponse(feedId, 2, body, {
          status: 200,
          headers: contentType ? { "Content-Type": contentType } : {},
        }),
      ).resolves.toMatchObject({
        outcome: "failed",
        errorClass: "parse",
        error: "HTTP 200: HTML document instead of RSS or Atom",
      });
      expect(await storedItems(feedId)).toEqual(existing);

      const attempt = await env.DB.prepare(
        "SELECT outcome, error_class, http_status, parser_status, new_items FROM feed_poll_attempts WHERE cycle_run_id = ?",
      )
        .bind("fixture-cycle-2")
        .first();

      expect(attempt).toEqual({
        outcome: "failed",
        error_class: "parse",
        http_status: 200,
        parser_status: "failure",
        new_items: 0,
      });
      expect(await feedDashboard()).toContain(
        "HTTP 200: HTML document instead of RSS or Atom",
      );
      expect(await loadFeed(feedId)).toMatchObject({
        consecutiveErrors: 1,
        lastSuccessfulPollAt: POLLED_AT + 1,
        lastError: "HTTP 200: HTML document instead of RSS or Atom",
        deactivatedAt: null,
      });
      await expect(
        pollResponse(feedId, 3, rssNamespaces),
      ).resolves.toMatchObject({
        outcome: "unchanged",
        newItems: 0,
      });
      expect(await storedItems(feedId)).toEqual(existing);
      expect(await loadFeed(feedId)).toMatchObject({
        consecutiveErrors: 0,
        lastError: null,
      });
    },
  );
  it.each([403, 503])(
    "retains HTTP %i and HTML evidence without exposing page content",
    async (status) => {
      const feedId = await subscribeToFixture(
        "https://denied.example.test/rss",
      );

      await pollResponse(feedId, 1, rssNamespaces);
      const existing = await storedItems(feedId);

      const body = htmlBlockPage.replace(
        "Verify access",
        "token=synthetic-sensitive-value",
      );

      const diagnostic = `HTTP ${status}${status === 403 ? " (permanent)" : ""}: HTML response instead of Feed content`;
      await expect(
        pollResponse(feedId, 2, body, {
          status,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ).resolves.toMatchObject({
        outcome: "failed",
        errorClass: "http",
        error: diagnostic,
      });
      expect(await loadFeed(feedId)).toMatchObject({
        consecutiveErrors: 1,
        lastError: diagnostic,
        deactivatedAt: null,
        lastSuccessfulPollAt: POLLED_AT + 1,
        checkIntervalMinutes: 30,
        nextPollAt: POLLED_AT + 2 + 30 * 60_000,
      });
      expect(await storedItems(feedId)).toEqual(existing);
      const dashboard = await feedDashboard();
      expect(dashboard).toContain(diagnostic);
      expect(dashboard).not.toContain("synthetic-sensitive-value");
      expect(dashboard).not.toContain("Cloudflare-IP");

      const attempt = await env.DB.prepare(
        "SELECT http_status, diagnostic, new_items FROM feed_poll_attempts WHERE cycle_run_id = ?",
      )
        .bind("fixture-cycle-2")
        .first();

      expect(attempt).toEqual({
        http_status: status,
        diagnostic,
        new_items: 0,
      });
      await pollResponse(feedId, 3, rssNamespaces);
      expect(await storedItems(feedId)).toEqual(existing);
      expect(await loadFeed(feedId)).toMatchObject({
        consecutiveErrors: 0,
        lastError: null,
      });
    },
  );

  it("trims oversized multibyte Item content without exceeding 50 KiB or splitting characters", async () => {
    const feedId = await subscribeToFixture("https://large.example.test/rss");

    const body = `<rss version="2.0"><channel><title>Large content</title>
      <item><guid>large-content</guid><description>${"€".repeat(18_000)}</description></item>
      </channel></rss>`;

    await expect(pollResponse(feedId, 1, body)).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });
    const stored = await storedItems(feedId);
    expect(stored[0]?.content).toContain("€".repeat(100));
    expect(stored[0]?.content).not.toContain("\uFFFD");
    expect(
      new TextEncoder().encode(stored[0]?.content ?? "").length,
    ).toBeLessThanOrEqual(51_200);
    await pollResponse(feedId, 2, body);
    expect(await storedItems(feedId)).toEqual(stored);
  });

  it("accepts a large body and more than 250 Items without partial writes or duplicates", async () => {
    const feedId = await subscribeToFixture("https://large.example.test/rss");

    const body = `<rss version="2.0"><channel><title>Large Feed</title>${Array.from(
      { length: 320 },
      (_, index) =>
        `<item><guid>large-${index}</guid><title>Item ${String(index).padStart(3, "0")}</title><description>${"z".repeat(8000)}</description></item>`,
    ).join("")}</channel></rss>`;

    expect(new TextEncoder().encode(body).length).toBeGreaterThan(2_500_000);
    await expect(pollResponse(feedId, 1, body)).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 320,
    });
    const stored = await storedItems(feedId);
    expect(stored).toHaveLength(320);
    expect(new Set(stored.map((item) => item.id)).size).toBe(320);
    expect(stored[0]?.title).toBe("Item 000");
    expect(stored[319]?.title).toBe("Item 319");
    expect(
      stored.every((item) => item.content?.includes("z".repeat(8000))),
    ).toBe(true);
    await expect(pollResponse(feedId, 2, body)).resolves.toMatchObject({
      outcome: "unchanged",
      newItems: 0,
    });
    expect(await storedItems(feedId)).toEqual(stored);
    expect(await loadFeed(feedId)).toMatchObject({
      consecutiveErrors: 0,
      lastError: null,
    });
  });

  it("preserves Items through unrecoverable XML and deduplicates after recovery", async () => {
    const feedId = await subscribeToFixture("https://broken.example.test/rss");
    await pollResponse(feedId, 1, rssNamespaces);
    const stored = await storedItems(feedId);
    await expect(
      pollResponse(feedId, 2, unrecoverableXml),
    ).resolves.toMatchObject({ outcome: "failed", errorClass: "parse" });
    expect(await storedItems(feedId)).toEqual(stored);
    expect(await loadFeed(feedId)).toMatchObject({
      consecutiveErrors: 1,
      lastSuccessfulPollAt: POLLED_AT + 1,
    });
    expect(await feedDashboard()).toContain("Malformed XML");

    const recovered = rssNamespaces.replace(
      "</channel>",
      `<item><guid>after-recovery</guid><title>Discovered after recovery</title></item></channel>`,
    );

    await expect(pollResponse(feedId, 3, recovered)).resolves.toMatchObject({
      outcome: "new_items",
      newItems: 1,
    });
    expect(await storedItems(feedId)).toEqual(expect.arrayContaining(stored));
    expect(await storedItems(feedId)).toHaveLength(3);
    expect(await loadFeed(feedId)).toMatchObject({
      consecutiveErrors: 0,
      lastError: null,
      checkIntervalMinutes: 30,
    });
    await expect(pollResponse(feedId, 4, recovered)).resolves.toMatchObject({
      outcome: "unchanged",
      newItems: 0,
    });
    expect(await storedItems(feedId)).toHaveLength(3);
  });

  it.each([
    { retryAfter: "10800", interval: 180 },
    { retryAfter: "Sat, 01 Jun 2024 15:00:00 GMT", interval: 180 },
    { retryAfter: "invalid", interval: 60 },
    { retryAfter: "Sat, 01 Jun 2024 10:00:00 GMT", interval: 60 },
  ])(
    "honors Retry-After $retryAfter without turning 429 into a Feed error",
    async ({ retryAfter, interval }) => {
      const feedId = await subscribeToFixture(
        "https://limited.example.test/rss",
      );

      await pollResponse(feedId, 1, rssNamespaces);
      const existing = await storedItems(feedId);
      await expect(
        pollResponse(feedId, 2, htmlBlockPage, {
          status: 429,
          headers: { "Retry-After": retryAfter },
        }),
      ).resolves.toMatchObject({ outcome: "rate_limited" });
      expect(await loadFeed(feedId)).toMatchObject({
        consecutiveErrors: 0,
        deactivatedAt: null,
        checkIntervalMinutes: interval,
        nextPollAt: POLLED_AT + 2 + interval * 60_000,
        lastSuccessfulPollAt: POLLED_AT + 1,
        lastError: "HTTP 429 (rate limited)",
      });
      expect(await storedItems(feedId)).toEqual(existing);
      expect(await feedDashboard()).toContain("HTTP 429 (rate limited)");
      await expect(
        pollResponse(feedId, 3, rssNamespaces),
      ).resolves.toMatchObject({ outcome: "unchanged", newItems: 0 });
      expect(await storedItems(feedId)).toEqual(existing);
      expect(await loadFeed(feedId)).toMatchObject({
        consecutiveErrors: 0,
        lastError: null,
      });
    },
  );

  it("keeps 403 permanent Deactivation and requires intentional reactivation before recovery", async () => {
    const feedId = await subscribeToFixture("https://denied.example.test/rss");
    await pollResponse(feedId, 1, rssNamespaces);
    const existing = await storedItems(feedId);
    await pollResponse(feedId, 2, "Access denied", { status: 403 });
    await pollResponse(feedId, 3, "Access denied", { status: 403 });
    expect(await loadFeed(feedId)).toMatchObject({
      consecutiveErrors: 2,
      deactivatedAt: POLLED_AT + 3,
      deactivationReason: "automatic_permanent",
      lastError: "HTTP 403 (permanent)",
    });
    await expect(pollResponse(feedId, 4, rssNamespaces)).resolves.toMatchObject(
      { outcome: "skipped" },
    );
    expect(await storedItems(feedId)).toEqual(existing);
    await expect(
      createFeedHealth(env.DB, () => POLLED_AT + 5).reactivate(
        "dev-user-id",
        feedId,
      ),
    ).resolves.toBe(true);
    await expect(pollResponse(feedId, 6, rssNamespaces)).resolves.toMatchObject(
      { outcome: "unchanged", newItems: 0 },
    );
    expect(await loadFeed(feedId)).toMatchObject({
      consecutiveErrors: 0,
      lastError: null,
      deactivatedAt: null,
    });
    expect(await storedItems(feedId)).toEqual(existing);
  });

  it.each(["network", "transport-abort", "body-abort"])(
    "preserves Items and recovers after %s without leaking diagnostics",
    async (failure) => {
      const feedId = await subscribeToFixture(
        "https://unavailable.example.test/rss",
      );

      await pollResponse(feedId, 1, rssNamespaces);
      const existing = await storedItems(feedId);

      const transport: FeedTransport = {
        async get() {
          if (failure === "network") {
            throw new Error(
              `Request failed for https://fixture:synthetic-password@unavailable.example.test/rss#synthetic-fragment https://unavailable.example.test/rss?token=synthetic-query Bearer synthetic-bearer auth=synthetic-auth ${"x".repeat(700)}`,
            );
          }

          if (failure === "transport-abort") {
            throw new DOMException("Request aborted", "AbortError");
          }

          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(
                  new DOMException("Response body aborted", "AbortError"),
                );
              },
            }),
          );
        },
      };

      await expect(pollResponse(feedId, 2, transport)).resolves.toMatchObject({
        outcome: "failed",
        errorClass: "network",
      });
      expect(await storedItems(feedId)).toEqual(existing);
      const health = await loadFeed(feedId);
      expect(health).toMatchObject({
        consecutiveErrors: 1,
        lastSuccessfulPollAt: POLLED_AT + 1,
      });

      const attempt = await env.DB.prepare(
        "SELECT http_status, diagnostic, new_items, error_class FROM feed_poll_attempts WHERE cycle_run_id = ?",
      )
        .bind("fixture-cycle-2")
        .first<{
          http_status: number | null;
          diagnostic: string;
          new_items: number;
          error_class: string;
        }>();

      expect(attempt).toMatchObject({
        http_status: failure === "body-abort" ? 200 : null,
        new_items: 0,
        error_class: "network",
      });
      expect(attempt?.diagnostic.length).toBeLessThanOrEqual(500);
      const dashboard = await feedDashboard();

      for (const value of [
        "synthetic-password",
        "synthetic-fragment",
        "synthetic-query",
        "synthetic-bearer",
        "synthetic-auth",
      ]) {
        expect(attempt?.diagnostic).not.toContain(value);
        expect(dashboard).not.toContain(value);
      }

      await expect(
        pollResponse(feedId, 3, rssNamespaces),
      ).resolves.toMatchObject({ outcome: "unchanged", newItems: 0 });
      expect(await storedItems(feedId)).toEqual(existing);
      expect(await loadFeed(feedId)).toMatchObject({
        consecutiveErrors: 0,
        lastError: null,
      });
    },
  );

  it("accepts valid RSS mislabeled as HTML instead of diagnosing a block from headers alone", async () => {
    const feedId = await subscribeToFixture(
      "https://mislabeled.example.test/rss",
    );

    await expect(
      pollResponse(feedId, 1, rssNamespaces, {
        headers: { "Content-Type": "text/html" },
      }),
    ).resolves.toMatchObject({ outcome: "new_items", newItems: 2 });
    expect(await loadFeed(feedId)).toMatchObject({
      consecutiveErrors: 0,
      lastError: null,
    });
  });

  it("normalizes RSS namespaces, identities, dates, entities, and relative links", async () => {
    const feedId = await subscribeToFixture(
      "https://feeds.example.test/notes/feed.xml",
    );

    await expect(pollResponse(feedId, 1, rssNamespaces)).resolves.toMatchObject(
      {
        outcome: "new_items",
        newItems: 2,
      },
    );

    const expectedLinkId = await deriveItemId(
      "https://feeds.example.test/articles/link-identity",
    );

    const expectedGuidId = await deriveItemId("observed-alpha-id");
    expect(await storedItems(feedId)).toEqual([
      {
        id: expectedLinkId,
        title: "Link identity with an invalid date",
        url: "https://feeds.example.test/articles/link-identity",
        content: "Café & tea",
        author: null,
        publishedAt: POLLED_AT + 1,
      },
      {
        id: expectedGuidId,
        title: "Research & Development",
        url: "https://feeds.example.test/articles/alpha",
        content: "<p>Full &amp; rich story.</p>",
        author: "Ava Example",
        publishedAt: Date.parse("2024-04-02T10:30:00Z"),
      },
    ]);

    await expect(pollResponse(feedId, 2, rssNamespaces)).resolves.toMatchObject(
      {
        outcome: "unchanged",
        newItems: 0,
      },
    );
    expect(await storedItems(feedId)).toHaveLength(2);
    expect(await loadFeed(feedId)).toMatchObject({
      consecutiveErrors: 0,
      lastSuccessfulPollAt: POLLED_AT + 2,
    });
  });

  it("normalizes Atom alternate links, encoded content, and missing fields", async () => {
    const feedId = await subscribeToFixture(
      "https://journal.example.test/feeds/main.atom",
    );

    await expect(
      pollResponse(feedId, 1, atomAlternateLinks),
    ).resolves.toMatchObject({ outcome: "new_items", newItems: 2 });

    expect(await storedItems(feedId)).toEqual([
      {
        id: await deriveItemId(
          "https://journal.example.test/entries/link-only",
        ),
        title: null,
        url: "https://journal.example.test/entries/link-only",
        content: "Entry without a title, identifier, or date.",
        author: null,
        publishedAt: POLLED_AT + 1,
      },
      {
        id: await deriveItemId(
          "https://journal.example.test/entries/42?from=feed&lang=en",
        ),
        title: "Fish & Chips",
        url: "https://journal.example.test/entries/42?from=feed&lang=en",
        content: "<p>Complete entry with é and &amp;.</p>",
        author: "Sam Example",
        publishedAt: Date.parse("2024-05-06T07:08:09Z"),
      },
    ]);

    await expect(
      pollResponse(feedId, 2, atomAlternateLinks),
    ).resolves.toMatchObject({ outcome: "unchanged", newItems: 0 });
    expect(await storedItems(feedId)).toHaveLength(2);
  });

  it.each([
    {
      format: "Atom",
      parserStatus: "success",
      identity: "https://identity.example.test/notes/existing",
      body: `<feed xmlns="http://www.w3.org/2005/Atom">
        <title>Identity Feed</title><entry><id>urn:uuid:existing-atom</id>
        <link rel="related" href="/related"/><link rel="alternate" href="/notes/existing"/>
        <title>Existing Item</title><published>2024-05-31T12:00:00Z</published>
        </entry></feed>`,
    },
    {
      format: "RDF",
      parserStatus: "success",
      identity: "https://identity.example.test/notes/existing",
      body: `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
        xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel rdf:about="https://identity.example.test/feed.xml"><title>Identity Feed</title>
        <link>https://identity.example.test/</link><description>Identity test</description></channel>
        <item rdf:about="urn:uuid:existing-rdf"><title>Existing Item</title>
        <link>/notes/existing</link><dc:date>2024-05-31T12:00:00Z</dc:date></item></rdf:RDF>`,
    },
    {
      format: "malformed Atom",
      parserStatus: "fallback",
      identity: "urn:uuid:existing-atom",
      body: `<feed xmlns="http://www.w3.org/2005/Atom">
        <title>Identity Feed</title><entry><id>urn:uuid:existing-atom</id>
        <link rel="alternate" href="/notes/existing"/><title>Existing Item</title>
        <published>2024-05-31T12:00:00Z</published></entry>`,
    },
    {
      format: "malformed RDF",
      parserStatus: "fallback",
      identity: "/notes/existing",
      body: `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
        xmlns="http://purl.org/rss/1.0/"><channel><title>Identity Feed</title></channel>
        <item rdf:about="urn:uuid:existing-rdf"><title>Existing Item</title>
        <link>/notes/existing</link></item>`,
    },
  ])(
    "preserves persisted $format Item IDs and Item State across the parser upgrade",
    async ({ body, identity, parserStatus }) => {
      const feedId = await subscribeToFixture(
        "https://identity.example.test/feed.xml",
      );

      const itemId = await deriveItemId(identity);
      const db = getDb(env.DB);
      await db.insert(items).values({
        id: itemId,
        feedId,
        title: "Existing Item",
        url: "https://identity.example.test/notes/existing",
        content: "Previously ingested content",
        publishedAt: Date.parse("2024-05-31T12:00:00Z"),
        fetchedAt: POLLED_AT - 1000,
      });
      await db.insert(itemState).values({
        itemId,
        userId: "dev-user-id",
        isRead: 1,
        isStarred: 1,
        readAt: POLLED_AT - 500,
      });
      const existingItems = await storedItems(feedId);
      const existingState = await db.select().from(itemState).all();

      for (const cycleNumber of [1, 2]) {
        await expect(
          pollResponse(feedId, cycleNumber, body),
        ).resolves.toMatchObject({
          outcome: "unchanged",
          newItems: 0,
        });
        expect(await storedItems(feedId)).toEqual(existingItems);
        expect(await db.select().from(itemState).all()).toEqual(existingState);
        expect(
          await env.DB.prepare(
            "SELECT parser_status FROM feed_poll_attempts WHERE cycle_run_id = ?",
          )
            .bind(`fixture-cycle-${cycleNumber}`)
            .first(),
        ).toEqual({ parser_status: parserStatus });
      }
    },
  );

  it.each([
    {
      format: "Atom",
      body: `<feed xmlns="http://www.w3.org/2005/Atom"><title>No links</title>
        <entry><id>urn:uuid:no-link-atom</id><title>No link</title></entry></feed>`,
    },
    {
      format: "RDF",
      body: `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
        xmlns="http://purl.org/rss/1.0/"><channel><title>No links</title></channel>
        <item rdf:about="urn:uuid:no-link-rdf"><title>No link</title></item></rdf:RDF>`,
    },
  ])(
    "skips strict $format Items without a URL as before the upgrade",
    async ({ body }) => {
      const feedId = await subscribeToFixture(
        "https://identity.example.test/feed.xml",
      );

      await expect(pollResponse(feedId, 1, body)).resolves.toMatchObject({
        outcome: "unchanged",
        newItems: 0,
      });
      expect(await storedItems(feedId)).toEqual([]);
    },
  );

  it.each([
    {
      name: "dc:date only",
      dates: "<dc:date>2024-05-31T09:00:00Z</dc:date>",
      publishedAt: Date.parse("2024-05-31T09:00:00Z"),
    },
    {
      name: "pubDate before dc:date",
      dates:
        "<pubDate>Fri, 31 May 2024 10:00:00 GMT</pubDate><dc:date>2024-05-31T09:00:00Z</dc:date>",
      publishedAt: Date.parse("2024-05-31T10:00:00Z"),
    },
    {
      name: "invalid pubDate does not fall through to dc:date",
      dates:
        "<pubDate>invalid</pubDate><dc:date>2024-05-31T09:00:00Z</dc:date>",
      publishedAt: POLLED_AT + 1,
    },
    {
      name: "empty pubDate falls through to dc:date",
      dates: "<pubDate></pubDate><dc:date>2024-05-31T09:00:00Z</dc:date>",
      publishedAt: Date.parse("2024-05-31T09:00:00Z"),
    },
    {
      name: "first dc:date wins",
      dates:
        "<dc:date>2024-05-31T09:00:00Z</dc:date><dc:date>2024-05-31T10:00:00Z</dc:date>",
      publishedAt: Date.parse("2024-05-31T09:00:00Z"),
    },
  ])(
    "preserves RSS publication date precedence: $name",
    async ({ dates, publishedAt }) => {
      const feedId = await subscribeToFixture(
        "https://dates.example.test/feed.xml",
      );

      const body = `<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <channel><title>Dates</title><item><guid>dated-item</guid><title>Dated Item</title>
      ${dates}</item></channel></rss>`;

      await expect(pollResponse(feedId, 1, body)).resolves.toMatchObject({
        outcome: "new_items",
        newItems: 1,
      });
      const stored = await storedItems(feedId);
      expect(stored).toEqual([
        expect.objectContaining({
          id: await deriveItemId("dated-item"),
          publishedAt,
        }),
      ]);
      await expect(pollResponse(feedId, 2, body)).resolves.toMatchObject({
        outcome: "unchanged",
        newItems: 0,
      });
      expect(await storedItems(feedId)).toEqual(stored);
    },
  );

  it("recovers a truncated RSS document with the production fallback parser", async () => {
    const feedId = await subscribeToFixture(
      "https://broken.example.test/feed.xml",
    );

    await expect(
      pollResponse(feedId, 1, malformedRecoverableRss),
    ).resolves.toMatchObject({ outcome: "new_items", newItems: 1 });

    expect(await storedItems(feedId)).toEqual([
      {
        id: await deriveItemId("recovered-item-id"),
        title: "Recovered Item",
        url: "https://broken.example.test/notes/recovered",
        content:
          "<p>Recovered full content with the complete body from the source.</p>",
        author: null,
        publishedAt: Date.parse("2024-04-03T12:00:00Z"),
      },
    ]);

    const attempt = await env.DB.prepare(
      `SELECT outcome, parser_status, diagnostic
         FROM feed_poll_attempts WHERE cycle_run_id = ?`,
    )
      .bind("fixture-cycle-1")
      .first();

    expect(attempt).toEqual({
      outcome: "new_items",
      parser_status: "fallback",
      diagnostic: null,
    });

    await expect(
      pollResponse(feedId, 2, malformedRecoverableRss),
    ).resolves.toMatchObject({ outcome: "unchanged", newItems: 0 });
    expect(await storedItems(feedId)).toHaveLength(1);
  });

  it("records a useful parse failure and clears Feed health after recovery", async () => {
    const feedId = await subscribeToFixture(
      "https://recovery.example.test/feed.xml",
    );

    await expect(
      pollResponse(feedId, 1, "This response is not RSS or Atom."),
    ).resolves.toMatchObject({ outcome: "failed", errorClass: "parse" });

    interface FailedAttempt {
      outcome: string;
      error_class: string;
      parser_status: string;
      diagnostic: string;
    }

    const failedAttempt = await env.DB.prepare(
      `SELECT outcome, error_class, parser_status, diagnostic
         FROM feed_poll_attempts WHERE cycle_run_id = ?`,
    )
      .bind("fixture-cycle-1")
      .first<FailedAttempt>();

    expect(failedAttempt).toMatchObject({
      outcome: "failed",
      error_class: "parse",
      parser_status: "failure",
    });
    expect(String(failedAttempt?.diagnostic).trim()).toMatch(/^Malformed XML:/);
    expect(await loadFeed(feedId)).toMatchObject({
      consecutiveErrors: 1,
      lastSuccessfulPollAt: null,
    });

    await expect(pollResponse(feedId, 2, rssNamespaces)).resolves.toMatchObject(
      {
        outcome: "new_items",
        newItems: 2,
      },
    );
    expect(await loadFeed(feedId)).toMatchObject({
      consecutiveErrors: 0,
      lastSuccessfulPollAt: POLLED_AT + 2,
    });

    const recoveredHealth = await env.DB.prepare(
      "SELECT last_error, deactivated_at FROM feeds WHERE id = ?",
    )
      .bind(feedId)
      .first();

    expect(recoveredHealth).toEqual({ last_error: null, deactivated_at: null });

    await expect(pollResponse(feedId, 3, rssNamespaces)).resolves.toMatchObject(
      {
        outcome: "unchanged",
        newItems: 0,
      },
    );
    expect(await storedItems(feedId)).toHaveLength(2);
  });
});
