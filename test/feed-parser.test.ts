import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  feeds,
  feedPollAttempts,
  items,
  itemState,
  itemSummaries,
} from "../src/db/schema";
import { processSummary } from "../src/feed/summary-jobs";
import { fixtureInference, fixturePage } from "../src/feed/summary-fixtures";
import { fetchApi, seedToken } from "./fixtures/api";
import { deriveItemId } from "../src/lib/crypto";
import { parseFeed } from "../src/lib/feed-parser";
import { db, NOW, poll, rss, seedFeed, userId } from "./fixtures/feeds/poll";
import atomAlternateLinks from "./fixtures/feeds/atom-alternate-links.xml?raw";
import truncatedRss from "./fixtures/feeds/malformed-recoverable-rss.xml?raw";
import rssNamespaces from "./fixtures/feeds/rss-namespaces.xml?raw";
import domains from "./fixtures/feeds/summary-domains.xml?raw";
import excerptFeed from "./fixtures/feeds/summary-excerpts.xml?raw";
import articlePage from "./fixtures/summary-article.html?raw";

const page = "contents?s=user/-/state/com.google/reading-list";

beforeEach(seedFeed);

function storedItems() {
  return db.select().from(items).orderBy(items.title);
}

/** Use the same Worker entry point for reading Items and changing dashboard settings. */
async function workerRequest(path: string, init?: RequestInit) {
  const response = await fetchApi(path, init);
  expect(response.status).toBe(200);
  return response;
}

async function stream(path: string) {
  return workerRequest("/reader/api/0/stream/" + path, {
    headers: { Authorization: "GoogleLogin auth=fixture" },
  });
}

async function readStream(path = page) {
  const response = await stream(path);
  return (
    await response.json<{
      items: Array<{ title: string; summary: { content: string } }>;
    }>()
  ).items;
}

describe("Feed parser compatibility", () => {
  it("normalizes RSS namespaces, identities, dates, entities, and relative links", async () => {
    await poll(rssNamespaces);
    const expectedLinkId = await deriveItemId(
      "https://feeds.example.test/articles/link-identity",
    );

    const expectedGuidId = await deriveItemId("observed-alpha-id");
    expect(await storedItems()).toMatchObject([
      {
        id: expectedLinkId,
        title: "Link identity with an invalid date",
        url: "https://feeds.example.test/articles/link-identity",
        content: "Café & tea",
        author: null,
        publishedAt: NOW,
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
  });

  it("normalizes Atom alternate links, encoded content, and missing fields", async () => {
    await poll(atomAlternateLinks);
    expect(await storedItems()).toMatchObject([
      {
        id: await deriveItemId(
          "https://journal.example.test/entries/link-only",
        ),
        title: null,
        url: "https://journal.example.test/entries/link-only",
        content: "Entry without a title, identifier, or date.",
        author: null,
        publishedAt: NOW,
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
  });

  it("prefers pubDate over the first dc:date, except when pubDate is empty", () => {
    const dates =
      "<dc:date>2024-05-31T09:00:00Z</dc:date><dc:date>2024-05-31T10:00:00Z</dc:date>";
    const parsed = parseFeed(
      rss(`
      <item><pubDate>Fri, 31 May 2024 11:00:00 GMT</pubDate>${dates}</item>
      <item><pubDate>invalid</pubDate>${dates}</item>
      <item><pubDate/>${dates}</item>`),
    );
    expect(parsed.items.map((item) => item.isoDate)).toEqual([
      "Fri, 31 May 2024 11:00:00 GMT",
      null,
      "2024-05-31T09:00:00Z",
    ]);
  });

  it.each([
    {
      format: "Atom",
      parserStatus: "success",
      identity: "https://feeds.example.test/notes/existing",
      body: `<feed xmlns="http://www.w3.org/2005/Atom">
        <title>Identity Feed</title><entry><id>urn:uuid:existing-atom</id>
        <link rel="related" href="/related"/><link rel="alternate" href="/notes/existing"/>
        <title>Existing Item</title><published>2024-05-31T12:00:00Z</published>
        </entry><entry><id>urn:no-link</id></entry></feed>`,
    },
    {
      format: "RDF",
      parserStatus: "success",
      identity: "https://feeds.example.test/notes/existing",
      body: `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
        xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel rdf:about="https://feeds.example.test/feed.xml"><title>Identity Feed</title>
        <link>https://feeds.example.test/</link><description>Identity test</description></channel>
        <item rdf:about="urn:uuid:existing-rdf"><title>Existing Item</title>
        <link>/notes/existing</link><dc:date>2024-05-31T12:00:00Z</dc:date></item><item rdf:about="urn:no-link"><title>No link</title></item></rdf:RDF>`,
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
      const itemId = await deriveItemId(identity);
      await db.insert(items).values({
        id: itemId,
        feedId: "feed",
        title: "Original",
        fetchedAt: NOW - 1,
      });
      await db
        .insert(itemState)
        .values({ itemId, userId, isRead: 1, isStarred: 1 });

      await expect(poll(body)).resolves.toMatchObject({
        outcome: "unchanged",
        newItems: 0,
      });
      expect(await db.select().from(feedPollAttempts)).toMatchObject([
        { parserStatus },
      ]);
      expect(await storedItems()).toMatchObject([
        { id: itemId, title: "Original" },
      ]);
      expect(await db.select().from(itemState)).toMatchObject([
        { itemId, isRead: 1, isStarred: 1 },
      ]);
    },
  );

  it("paginates recovered Items with invalid dates after the initial backload", async () => {
    await seedToken("fixture", userId);
    await db.update(feeds).set({ initialBackloadCompletedAt: NOW - 1 });
    await poll(truncatedRss);
    const recovered = await deriveItemId("recovered-item-id");
    const invalid = await deriveItemId("bad-date");
    expect(await db.select().from(feedPollAttempts)).toMatchObject([
      { parserStatus: "fallback", diagnostic: null },
    ]);
    expect(await storedItems()).toMatchObject([
      { id: invalid, publishedAt: NOW },
      {
        id: recovered,
        title: "Recovered Item",
        url: "https://feeds.example.test/notes/recovered",
        content:
          "<p>Recovered full content with the complete body from the source.</p>",
        publishedAt: Date.parse("2024-06-01T10:00:00Z"),
      },
    ]);
    const contents = page + "&n=1";
    const ids = "items/ids?s=user/-/state/com.google/reading-list&n=1";
    const first = await (
      await stream(contents)
    ).json<{ items: Array<unknown>; continuation: string }>();
    const refs = await (
      await stream(ids)
    ).json<{ itemRefs: Array<unknown>; continuation: string }>();
    const prefix = "tag:google.com,2005:reader/item/";
    expect(first.items).toMatchObject([
      { id: prefix + invalid, published: NOW / 1000 },
    ]);
    expect(refs.itemRefs).toMatchObject([{ id: prefix + invalid }]);
    expect(
      await readStream(
        contents + "&c=" + encodeURIComponent(first.continuation),
      ),
    ).toMatchObject([{ id: prefix + recovered }]);
    expect(
      await (
        await stream(ids + "&c=" + encodeURIComponent(refs.continuation))
      ).json(),
    ).toMatchObject({ itemRefs: [{ id: prefix + recovered }] });
  });
});

const article = (id: string, host: string) => `<item>
      <guid>${id}</guid><title>${id}</title><author>Ada</author>
      <link>https://${host}/post?a=1&amp;b=2</link>
      <description>Original</description></item>`;

/** Queue summaries from parsed Feed fields, not hand-built Item rows. */
async function pollForSummaries(body: string) {
  await env.DB.exec("UPDATE summary_settings SET enabled = 1");
  await env.DB.exec(
    "INSERT INTO summary_rules (hostname, enabled, created_at, updated_at) VALUES ('example.org',1,0,0)",
  );
  await poll(body);
  return storedItems();
}

async function save(path: string, value: unknown) {
  await workerRequest("/app/api/summaries" + path, {
    method: "POST",
    headers: { Origin: "http://localhost", "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });
}

describe("Summary inputs and Reader output", () => {
  it("keeps Reader's original long body but omits hidden text from inference", async () => {
    const visible = "The shop clears only the changed product page. ".repeat(
      15,
    );
    const body = `<article><p>${visible}</p><p style="opacity:0">Reader-only detail.</p></article>`;
    const [item] = await pollForSummaries(
      rss(`<item><title>Long</title><link>https://example.org/long</link>
      <content:encoded><![CDATA[${body}]]></content:encoded></item>`),
    );
    expect(item.content).toContain("Reader-only detail.");
    const run = vi.fn(async () => ({ response: "Summary" }));
    const request = vi.fn(async () => new Response(null, { status: 403 }));
    await processSummary(env, item.id, run, Date.now, request);
    expect(request).not.toHaveBeenCalled();
    expect(JSON.stringify(run.mock.calls)).toContain("The shop clears");
    expect(JSON.stringify(run.mock.calls)).not.toContain("Reader-only detail.");
    expect(await storedItems()).toMatchObject([{ content: item.content }]);
  });

  it("applies dashboard prompts by article hostname on a multi-domain Feed", async () => {
    const model = "@cf/test/alternate";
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
    await poll(domains);
    const articles = await storedItems();
    expect(articles).toHaveLength(2);
    await seedToken("fixture", userId);
    const request = vi.fn(async (url: string) => fixturePage(url));
    for (const [index, item] of articles.entries()) {
      const run = vi.fn(async (...args: Parameters<typeof fixtureInference>) =>
        fixtureInference(...args),
      );
      await processSummary(env, item.id, run, Date.now, request);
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

    const completed = await readStream();
    expect(
      completed.find((row) => row.title === articles[0].title)?.summary.content,
    ).toContain("a shop can update a price");
    expect(
      completed.find((row) => row.title === articles[1].title)?.summary.content,
    ).toContain("a question to revisit tomorrow");
    await save("/rules", {
      ...rules[1],
      previous: rules[1].hostname,
      enabled: false,
    });

    const journal = await readStream("items/contents?i=" + articles[1].id);
    expect(journal).toMatchObject([
      { summary: { content: "I kept forgetting what I had tried." } },
    ]);
    expect(await readStream()).toContainEqual(journal[0]);
    const response = await workerRequest("/app/api/feeds/feed");
    expect(await response.json()).toMatchObject({
      summaryRules: [
        { hostname: rules[0].hostname, enabled: true },
        { hostname: rules[1].hostname, enabled: false },
      ],
    });
  });

  it("summarizes the downloaded article, never the excerpt, and keeps the inaccessible Item original", async () => {
    const original = await pollForSummaries(excerptFeed);
    await seedToken("fixture", userId);
    const request = vi.fn(async (url: string) =>
      url === "https://example.org/full"
        ? new Response(articlePage, {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          })
        : new Response("Private access details", { status: 403 }),
    );
    const run = vi.fn(async () => ({ response: "<b>17 seconds</b>" }));
    for (const item of original) {
      await processSummary(env, item.id, run, Date.now, request);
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
    const rows = await readStream();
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
    expect(await storedItems()).toEqual(original);
  });

  it("uses shorter full RSS content without changing the longer Reader field and fetches truncated content", async () => {
    const [full, truncated] = await pollForSummaries(
      rss(`
      <item><title>Full</title><link>https://example.org/full</link><description>This teaser is longer than the complete Feed body.</description>
        <content:encoded><![CDATA[<p>Complete body.</p>]]></content:encoded></item>
      <item><title>Truncated</title><link>https://example.org/long</link><content:encoded>${"x".repeat(53_000)}</content:encoded></item>
      `),
    );
    expect(full.content).toContain("This teaser");
    const run = vi.fn(async () => ({ response: "ok" }));
    const request = vi.fn(
      async () =>
        new Response("The full plain text article.", {
          headers: { "Content-Type": "text/plain" },
        }),
    );
    await processSummary(env, full.id, run, Date.now, request);
    expect(request).not.toHaveBeenCalled();
    expect(JSON.stringify(run.mock.calls)).toContain("Complete body.");
    expect(
      await env.DB.prepare(
        "SELECT alternate_feed_body FROM item_summaries WHERE item_id=?",
      )
        .bind(full.id)
        .first(),
    ).toEqual({ alternate_feed_body: null });
    await processSummary(env, truncated.id, run, Date.now, request);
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
      await processSummary(env, item.id, run, Date.now, request);
      expect(request).toHaveBeenCalledOnce();
      expect(JSON.stringify(run.mock.calls)).toContain("Complete linked text.");
      expect(JSON.stringify(run.mock.calls)).not.toContain(content);
    },
  );

  it("retrieves nominal full bodies ending in teasers and rejects another teaser on the page", async () => {
    const [item] = await pollForSummaries(
      rss(`<item><link>https://example.org/post</link>
      <content:encoded><![CDATA[<p>Preview [&hellip;]</p>]]></content:encoded></item>`),
    );
    const request = vi.fn(
      async () => new Response("Another excerpt. Read the full article →"),
    );
    const run = vi.fn(async () => ({ response: "ok" }));
    await processSummary(env, item.id, run, Date.now, request);
    expect(request).toHaveBeenCalledOnce();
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

  it("switches both Reader responses only for eligible new Items", async () => {
    await seedToken("fixture", userId);
    const old = article("old", "blog.example.test");
    await poll(rss(old));
    const settings = {
      enabled: true,
      model: "@cf/test/alternate",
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
    await poll(body, "second");
    const id = await deriveItemId("new");
    expect(await db.select().from(itemSummaries)).toMatchObject([
      { itemId: id, status: "pending", requiresRetrieval: 1 },
    ]);
    await db
      .insert(itemState)
      .values({ itemId: id, userId, isRead: 1, isStarred: 1 });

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
    // Check both Stream views against the original wire Item.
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
    await db
      .update(itemSummaries)
      .set({ status: "completed", summary: "<b>A & B</b>" });
    await poll(body, "rediscovery");
    await checkBoth(rendered);
    await save("", { ...settings, enabled: false });
    await checkBoth("Original");
    await save("", settings);
    await checkBoth(rendered);

    await db.update(itemSummaries).set({ status: "failed" });
    await checkBoth("Original");
    await db
      .update(itemSummaries)
      .set({ status: "completed", summary: "x".repeat(8193) });
    await checkBoth("Original");
    await db.update(itemSummaries).set({ summary: "Valid completion" });
    await env.DB.exec("DELETE FROM subscriptions");
    expect(await readStream(page)).toEqual([]);
    expect(await readStream(byId)).toEqual([]);
  });
});
