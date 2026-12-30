import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  itemFullText,
  items,
  itemState,
  subscriptions,
  users,
} from "../src/db/schema";
import type { ReaderResponse } from "../src/shared/dashboard-api";
import { createRetentionManager } from "../src/feed/retention";
import { deriveItemId } from "../src/lib/crypto";
import { getDb } from "../src/lib/db";
import { fetchApi, resetDashboard, seedFeed, seedToken } from "./fixtures/api";

const TOKEN = "reader-test-token";
const OTHER_TOKEN = "other-reader-test-token";
const READING_LIST = "user/-/state/com.google/reading-list";
const READ = "user/-/state/com.google/read";
const STARRED = "user/-/state/com.google/starred";
const ITEM = "tag:google.com,2005:reader/item/";
const FEED_URL = "https://example.org/feed";

beforeEach(async () => {
  await resetDashboard();
  await seedToken(TOKEN);
});

afterEach(() => vi.restoreAllMocks());

function auth(token = TOKEN) {
  return { Authorization: `GoogleLogin auth=${token}` };
}

/** Read successful Reader responses through the same API Token middleware as writes. */
async function get<T = unknown>(path: string, token = TOKEN) {
  const res = await fetchApi(`/reader/api/0/${path}`, { headers: auth(token) });
  expect(res.status).toBe(200);
  return res.json<T>();
}

function post(path: string, fields: Record<string, string> | URLSearchParams) {
  return fetchApi(`/reader/api/0/${path}`, {
    method: "POST",
    headers: auth(),
    body: new URLSearchParams(fields),
  });
}

/** Reader mutations acknowledge even a compatible no-op with plain text. */
async function mutate(
  path: string,
  fields: Record<string, string> | URLSearchParams,
) {
  const response = await post(path, fields);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("OK");
}

/** Give each Item a distinct hex ID and a predictable order when timestamps tie. */
async function seedItem(feedId: string, index = 1, publishedAt = 1000) {
  const id = index.toString(16).padStart(64, "0");
  await getDb(env.DB)
    .insert(items)
    .values({
      id,
      feedId,
      title: `Article ${index}`,
      url: `https://example.org/${index}`,
      content: `<p>Body ${index}</p>`,
      publishedAt,
      fetchedAt: publishedAt,
    });
  return id;
}

describe("Reader authentication", () => {
  it("accepts the FreshRSS login response as authorization for user-info", async () => {
    const login = await fetchApi("/api/greader.php/accounts/ClientLogin", {
      method: "POST",
      body: new URLSearchParams({ Email: "user@example.com", Passwd: TOKEN }),
    });
    expect(login.status).toBe(200);
    const token = (await login.text()).split("Auth=")[1].trim();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const route = "/api/greader.php/reader/api/0/user-info";
    const info = await fetchApi(route, {
      headers: { ...auth(token), "cf-ray": "reader-user-info-ray" },
    });
    expect(info.status).toBe(200);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({
      level: "info",
      message: `GET ${route}`,
      requestId: "reader-user-info-ray",
      route,
      status: 200,
    });
    expect(await info.json()).toEqual({
      userId: "dev-user-id",
      userEmail: "dev@localhost",
      userName: "dev@localhost",
      userProfileId: "dev-user-id",
    });
  });

  it("rejects invalid ClientLogin forms without logging submitted values", async () => {
    const path = "/accounts/ClientLogin";
    const form = {
      Passwd: "dummy-clientlogin-token",
      Email: "malformed-clientlogin-email",
      service: "dummy-clientlogin-service",
      ExtraCredential: "dummy-extra-credential",
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await fetchApi(path, {
      method: "POST",
      body: new URLSearchParams(form),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("BadAuthentication");
    expect(warn).toHaveBeenCalledTimes(1);
    const lines = JSON.stringify(warn.mock.calls);
    for (const value of Object.values(form)) {
      expect(lines).not.toContain(value);
    }
    const warning: unknown = JSON.parse(String(warn.mock.calls[0][0]));
    expect(warning).toMatchObject({
      message: "ClientLogin bad request",
      path,
      invalidFields: ["Email"],
    });
    expect(warning).not.toHaveProperty("errors");
  });

  it("rejects an empty ClientLogin password", async () => {
    const res = await fetchApi("/accounts/ClientLogin", {
      method: "POST",
      body: new URLSearchParams({ Email: "user@example.com", Passwd: "" }),
    });
    expect(res.status).toBe(403);
  });

  it("rejects requests without Authorization", async () => {
    expect((await fetchApi("/reader/api/0/user-info")).status).toBe(401);
  });

  it("rejects an unknown token on the FreshRSS mount", async () => {
    const res = await fetchApi("/api/greader.php/reader/api/0/user-info", {
      headers: auth("bad-token"),
    });
    expect(res.status).toBe(401);
  });
});

describe("Subscriptions", () => {
  it("lists a newly subscribed Feed with its Folder", async () => {
    await mutate("subscription/edit", {
      ac: "subscribe",
      s: `feed/${FEED_URL}`,
      t: "Example",
      a: "user/-/label/Tech",
    });
    expect(await get("subscription/list")).toEqual({
      subscriptions: [
        {
          id: expect.stringMatching(/^feed\/.+/),
          title: "Example",
          url: FEED_URL,
          htmlUrl: "",
          categories: [{ id: "user/-/label/Tech", label: "Tech" }],
        },
      ],
    });
  });

  it.each(["ID", "bare URL"])("unsubscribes by %s", async (kind) => {
    const id = await seedFeed({ feedUrl: FEED_URL });
    await mutate("subscription/edit", {
      ac: "unsubscribe",
      s: kind === "ID" ? `feed/${id}` : FEED_URL,
    });
    expect(await get("subscription/list")).toEqual({ subscriptions: [] });
  });

  it("edits a Subscription title and Folder without changing the Feed ID", async () => {
    const id = await seedFeed({ title: "Publisher" });
    await mutate("subscription/edit", {
      ac: "edit",
      s: `feed/${id}`,
      t: "Custom",
      a: "user/-/label/News",
    });
    expect(await get("subscription/list")).toMatchObject({
      subscriptions: [
        {
          id: `feed/${id}`,
          title: "Custom",
          categories: [{ id: "user/-/label/News", label: "News" }],
        },
      ],
    });
  });

  it("returns starred plus one tag per Folder", async () => {
    await seedFeed({ folder: "Tech" });
    await seedFeed({ folder: "Tech" });
    expect(await get("tag/list")).toEqual({
      tags: [{ id: STARRED }, { id: "user/-/label/Tech" }],
    });
  });

  it("quickadd returns the Stream ID of the resulting Subscription", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const response = await post("subscription/quickadd", {
      quickadd: FEED_URL,
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).not.toContain(FEED_URL);
    expect(response.status).toBe(200);
    const body = await response.json<{ streamId: string }>();
    expect(body).toMatchObject({
      numResults: 1,
      query: FEED_URL,
      streamId: expect.stringMatching(/^feed\/.+/),
    });
    expect(await get("subscription/list")).toMatchObject({
      subscriptions: [{ id: body.streamId, url: FEED_URL }],
    });
  });
});

describe("Stream contents", () => {
  it.each([
    ["", "contents"],
    ["/api/greader.php", "items/ids"],
  ])(
    "logs the matched %s Reader route without query values for stream/%s",
    async (mount, endpoint) => {
      await seedItem(await seedFeed());
      const route = `${mount}/reader/api/0/stream/${endpoint}`;
      const path = `${route}?s=${READING_LIST}&n=1`;
      const baseline = await fetchApi(path, { headers: auth() });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const response = await fetchApi(
        `${path}&continuation=continuationSecret73&access_token=queryTokenSecret73`,
        { headers: { ...auth(), "x-request-id": "reader-stream-request" } },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(await baseline.text());
      expect(log).toHaveBeenCalledTimes(1);
      const output = String(log.mock.calls[0][0]);
      expect(JSON.parse(output)).toMatchObject({
        level: "info",
        message: `stream/${endpoint}`,
        requestId: "reader-stream-request",
        route,
        status: 200,
        durationMs: expect.any(Number),
        userId: "dev-user-id",
      });
      expect(output).not.toMatch(
        /continuationSecret73|queryTokenSecret73|reading-list|reader-test-token/,
      );
    },
  );

  it("returns the Reader wire format for reading-list Items", async () => {
    const feedId = await seedFeed({
      title: "Example",
      htmlUrl: "https://example.org",
    });
    const id = await seedItem(feedId);
    expect(await get(`stream/contents?s=${READING_LIST}`)).toMatchObject({
      id: READING_LIST,
      items: [
        {
          id: ITEM + id,
          title: "Article 1",
          summary: { content: "<p>Body 1</p>" },
          origin: {
            streamId: `feed/${feedId}`,
            title: "Example",
            htmlUrl: "https://example.org",
          },
          categories: [READING_LIST],
        },
      ],
    });
  });

  it("looks up a full tag ID on GET", async () => {
    const id = await seedItem(await seedFeed());
    expect(await get(`stream/items/contents?i=${ITEM}${id}`)).toMatchObject({
      items: [{ id: ITEM + id, title: "Article 1" }],
    });
  });

  it("accepts a single short ID on POST", async () => {
    const id = await seedItem(await seedFeed());
    const res = await post("stream/items/contents", { i: id });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ items: [{ id: ITEM + id }] });
  });

  it("paginates across equal and older timestamps without gaps", async () => {
    const feed = await seedFeed();
    await seedItem(feed, 1, 2000);
    await seedItem(feed, 2, 2000);
    await seedItem(feed, 3, 1000);
    await seedItem(feed, 4, 3000);
    const first = await get<{ continuation: string }>("stream/contents?n=2");
    expect(first).toMatchObject({
      items: [{ title: "Article 4" }, { title: "Article 2" }],
      continuation: expect.any(String),
    });
    const second = await get(`stream/contents?n=2&c=${first.continuation}`);
    expect(second).toMatchObject({
      items: [{ title: "Article 1" }, { title: "Article 3" }],
    });
    expect(second).not.toHaveProperty("continuation");
  });

  it("paginates tied IDs in Stream order with string microsecond timestamps", async () => {
    const feed = await seedFeed();
    const earlier = await seedItem(feed, 1, 1);
    const tied = await seedItem(feed, 2, 2);
    const latest = await seedItem(feed, 3, 2);
    const first = await get<{ continuation: string }>("stream/items/ids?n=1");
    expect(first).toEqual({
      itemRefs: [{ id: ITEM + latest, timestampUsec: "2000" }],
      continuation: expect.any(String),
    });
    expect(await get(`stream/items/ids?n=2&c=${first.continuation}`)).toEqual({
      itemRefs: [
        { id: ITEM + tied, timestampUsec: "2000" },
        { id: ITEM + earlier, timestampUsec: "1000" },
      ],
    });
  });
});

describe("Stream selectors", () => {
  it.each(["feed/selected", `feed/${FEED_URL}`, "user/-/label/Tech"])(
    "filters to %s",
    async (s) => {
      await seedItem(
        await seedFeed({ id: "selected", feedUrl: FEED_URL, folder: "Tech" }),
      );
      await seedItem(await seedFeed({ folder: "News" }), 2);
      expect(
        await get(`stream/contents?${new URLSearchParams({ s })}`),
      ).toMatchObject({
        items: [{ title: "Article 1" }],
      });
    },
  );

  it("returns no Items for an unknown Feed instead of all subscriptions", async () => {
    await seedItem(await seedFeed());
    expect(await get("stream/contents?s=feed/unknown")).toMatchObject({
      items: [],
    });
  });

  it("interprets ot as Unix seconds", async () => {
    const feed = await seedFeed();
    await seedItem(feed, 1, 1000);
    await seedItem(feed, 2, 3000);
    expect(await get("stream/contents?ot=2")).toMatchObject({
      items: [{ title: "Article 2" }],
    });
  });
});

const unread = `stream/contents?xt=${READ}`;
const starred = `stream/contents?s=${STARRED}`;

const reader = "/app/api/reader";

function readerItem(id: string) {
  return `${reader}/items/${id}`;
}

function saveRead(itemId: string, isRead: boolean) {
  return fetchApi(reader + "/read", {
    method: "POST",
    headers: { Origin: "http://localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ itemId, isRead }),
  });
}

describe("dashboard Reader", () => {
  it("syncs explicit read changes with Current without changing stars", async () => {
    const id = await seedItem(await seedFeed({ title: "Example" }));
    await mutate("edit-tag", { i: id, a: STARRED });
    expect(await (await fetchApi(reader)).json()).toMatchObject({
      items: [{ id, feedTitle: "Example", isRead: false }],
    });
    expect(await get(unread)).toMatchObject({ items: [{ id: ITEM + id }] });

    const receipt = env.DB.prepare(
      "SELECT read_at FROM item_state WHERE item_id = ?",
    ).bind(id);
    expect(await (await saveRead(id, true)).json()).toEqual({ isRead: true });
    expect(await receipt.first("read_at")).toBeGreaterThan(0);
    expect(await get(starred)).toMatchObject({
      items: [{ id: ITEM + id, categories: [READING_LIST, READ, STARRED] }],
    });
    await mutate("edit-tag", { i: id, r: READ });
    expect(await (await fetchApi(reader)).json()).toMatchObject({
      items: [{ id, isRead: false }],
    });
    await mutate("edit-tag", { i: id, a: READ });
    expect(await (await fetchApi(reader)).json()).toMatchObject({
      items: [{ id, isRead: true }],
    });
    expect(await (await saveRead(id, false)).json()).toEqual({ isRead: false });
    expect(await receipt.first("read_at")).toBeNull();
    expect(await get(starred)).toMatchObject({
      items: [{ id: ITEM + id, categories: [READING_LIST, STARRED] }],
    });
    await mutate("edit-tag", { i: id, r: STARRED });
    expect((await fetchApi(readerItem(id))).status).toBe(404);
    expect((await saveRead(id, true)).status).toBe(404);
  });

  it("loads completed text and Feed fallback only for the selected Item, not in GReader", async () => {
    const db = getDb(env.DB);
    const feedId = await seedFeed();
    const statuses = [
      "completed",
      "pending",
      "processing",
      "failed",
      "skipped",
    ] as const;
    const fullText =
      "<p>The <em>complete article</em> has more than the Feed body.</p>";
    for (const [index, status] of statuses.entries()) {
      const id = await seedItem(feedId, index + 1);
      await db
        .insert(itemState)
        .values({ itemId: id, userId: "dev-user-id", isStarred: 1 });
      await db.insert(itemFullText).values({
        itemId: id,
        status,
        createdAt: 1,
        content: status === "completed" ? fullText : null,
        contentBytes:
          status === "completed"
            ? new TextEncoder().encode(fullText).length
            : null,
        diagnostic:
          status === "failed" ? "internal retrieval diagnostic" : null,
      });

      const detail = await fetchApi(readerItem(id));
      expect(detail.status).toBe(200);
      expect(detail.headers.get("Cache-Control")).toBe("no-store");
      expect(await detail.json()).toEqual({
        feedContent: `<p>Body ${index + 1}</p>`,
        fullText: status === "completed" ? fullText : null,
        fullTextPending: status === "pending" || status === "processing",
      });
      if (status === "completed") {
        expect(await get(`stream/items/contents?i=${id}`)).toMatchObject({
          items: [{ id: ITEM + id, summary: { content: "<p>Body 1</p>" } }],
        });
      }
    }

    const list = await (await fetchApi(reader)).json<ReaderResponse>();
    expect(list.items).toHaveLength(statuses.length);
    for (const row of list.items) {
      expect(Object.keys(row).sort()).toEqual([
        "author",
        "feedTitle",
        "id",
        "isRead",
        "publishedAt",
        "title",
        "url",
      ]);
    }
  });

  it("denies Items starred only by another User and Items outside current Subscriptions", async () => {
    const db = getDb(env.DB);
    const userId = "dev-user-id";
    const other = "other-user";
    await db
      .insert(users)
      .values({ id: other, email: "other@example.org", createdAt: 1 });
    const sharedFeed = await seedFeed();
    await db
      .insert(subscriptions)
      .values({ id: "shared-other", userId: other, feedId: sharedFeed });
    const own = await seedItem(sharedFeed, 1);
    const otherStar = await seedItem(sharedFeed, 2);
    const lostSubscription = await seedItem(
      await seedFeed({ userId: other }),
      3,
    );
    await db.insert(itemState).values([
      { itemId: own, userId, isStarred: 1 },
      { itemId: otherStar, userId: other, isStarred: 1 },
      { itemId: lostSubscription, userId, isStarred: 1 },
    ]);
    const list = await (await fetchApi(reader)).json<ReaderResponse>();
    expect(list.items.map((row) => row.id)).toEqual([own]);
    expect((await fetchApi(readerItem(own))).status).toBe(200);
    expect((await fetchApi(readerItem(otherStar))).status).toBe(404);
    expect((await fetchApi(readerItem(lostSubscription))).status).toBe(404);
  });

  it("keeps older stars accessible across a tied publication date", async () => {
    const feed = await seedFeed();
    const form = new URLSearchParams({ a: STARRED });
    for (let i = 1; i <= 11; i++) {
      form.append("i", await seedItem(feed, i, 1_700_000_000_000));
    }
    await mutate("edit-tag", form);
    const first = await (await fetchApi(reader)).json<ReaderResponse>();
    expect(first.items).toHaveLength(10);
    expect(first.continuation).toBeTruthy();
    const next = await fetchApi(reader + "?continuation=" + first.continuation);
    expect(await next.json()).toMatchObject({
      items: [{ title: "Article 1" }],
    });
  });

  it("rejects cross-origin, non-JSON and malformed read changes", async () => {
    const path = reader + "/read";
    const method = "POST";
    const headers = {
      Origin: "http://localhost",
      "Content-Type": "application/json",
    };
    const body = JSON.stringify({ itemId: "1", isRead: "false" });
    expect(
      (
        await fetchApi(path, {
          method,
          headers: { ...headers, Origin: "https://other.example" },
          body,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetchApi(path, {
          method,
          headers: { Origin: headers.Origin },
          body,
        })
      ).status,
    ).toBe(415);
    expect((await fetchApi(path, { method, headers, body })).status).toBe(400);
  });
});

describe("edit-tag", () => {
  it("removes a full tag ID from unread and restores it on unmark", async () => {
    const id = await seedItem(await seedFeed());
    await mutate("edit-tag", { i: ITEM + id, a: READ });
    expect(await get(unread)).toMatchObject({ items: [] });
    await mutate("edit-tag", { i: id, r: READ });
    expect(await get(unread)).toMatchObject({ items: [{ id: ITEM + id }] });
  });

  it("includes only starred Items until the star is removed", async () => {
    const feed = await seedFeed();
    const id = await seedItem(feed);
    await seedItem(feed, 2);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const form = { i: ITEM + id, a: STARRED, diagnostic: "form-field" };
    await mutate("edit-tag", { ...form, T: "dummy-edit-token" });
    expect(log).toHaveBeenCalledTimes(1);
    const output = String(log.mock.calls[0][0]);
    expect(JSON.parse(output)).toMatchObject({
      saveRequested: true,
      requestedCount: 1,
      changedCount: 1,
      changes: { isStarred: true },
      requestLogs: [
        { level: "info", message: "edit-tag: save requested" },
        { level: "info", message: "edit-tag" },
      ],
    });
    expect(output).not.toMatch(/dummy-edit-token|form-field/);
    expect(await get(starred)).toMatchObject({
      items: [{ id: ITEM + id, categories: [READING_LIST, STARRED] }],
    });
    log.mockClear();
    await mutate("edit-tag", { i: id, r: STARRED });
    expect(log.mock.calls.flat().join("\n")).not.toContain(
      "edit-tag: save requested",
    );
    expect(await get(starred)).toMatchObject({ items: [] });
  });

  it("restores an expired GUID Item only for a subscriber's late star", async () => {
    const db = getDb(env.DB);
    const feedId = await seedFeed({ userId: null });
    const id = await deriveItemId("urn:example:post:42");
    const identity = {
      id,
      feedId,
      title: "Cached story",
      url: "https://example.org/story",
      publishedAt: 1000,
    };
    await db
      .insert(items)
      .values({ ...identity, content: "Expired", fetchedAt: 1000 });
    await createRetentionManager(env.DB).purge(7);
    await mutate("edit-tag", { i: id, a: STARRED });
    await db
      .insert(subscriptions)
      .values({ id: "sub", userId: "dev-user-id", feedId });
    await mutate("edit-tag", { i: id, a: READ });
    await mutate("edit-tag", { i: id, r: STARRED });
    expect(await db.select().from(items)).toEqual([]);

    const form = new URLSearchParams({ a: STARRED, i: ITEM + id });
    form.append("i", id);
    form.append("i", "f".repeat(64));
    await mutate("edit-tag", form);
    await mutate("edit-tag", form);
    expect(await get(starred)).toMatchObject({
      items: [{ id: ITEM + id, title: identity.title }],
    });
    expect(await (await fetchApi(reader)).json()).toMatchObject({
      items: [
        {
          id,
          title: identity.title,
          url: identity.url,
          publishedAt: 1000,
          isRead: false,
        },
      ],
    });
    expect(await db.select().from(items)).toMatchObject([
      { ...identity, content: null },
    ]);
    expect(await db.select().from(itemFullText)).toMatchObject([
      { itemId: id },
    ]);
  });

  it("does not star an Item before subscribing", async () => {
    const feedId = await seedFeed({ userId: null });
    const id = await seedItem(feedId);
    await mutate("edit-tag", { i: id, a: STARRED });
    await getDb(env.DB)
      .insert(subscriptions)
      .values({ id: "sub", userId: "dev-user-id", feedId });
    expect(await get(starred)).toMatchObject({ items: [] });
  });
});

describe("mark-all-as-read", () => {
  it.each(["feed/selected", "user/-/label/Tech"])(
    "leaves Items outside %s unread",
    async (s) => {
      await seedItem(await seedFeed({ id: "selected", folder: "Tech" }));
      await seedItem(await seedFeed({ folder: "News" }), 2);
      await mutate("mark-all-as-read", { s });
      expect(await get(unread)).toMatchObject({
        items: [{ title: "Article 2" }],
      });
    },
  );

  it("treats a starred Stream as a no-op even when it contains unread Items", async () => {
    const id = await seedItem(await seedFeed());
    await mutate("edit-tag", { i: id, a: STARRED });
    await mutate("mark-all-as-read", { s: STARRED });
    expect(await get(`${starred}&xt=${READ}`)).toMatchObject({
      items: [{ id: ITEM + id }],
    });
  });

  it("treats an unsupported Stream as a no-op", async () => {
    const id = await seedItem(await seedFeed());
    await mutate("mark-all-as-read", { s: READ });
    expect(await get(unread)).toMatchObject({ items: [{ id: ITEM + id }] });
  });

  it("does not mark Items in an unsubscribed Feed", async () => {
    const feedId = await seedFeed({ userId: null });
    const id = await seedItem(feedId);
    await mutate("mark-all-as-read", { s: `feed/${feedId}` });
    await getDb(env.DB)
      .insert(subscriptions)
      .values({ id: "sub", userId: "dev-user-id", feedId });
    expect(await get(unread)).toMatchObject({ items: [{ id: ITEM + id }] });
  });

  it("respects the microsecond cutoff on the reading list", async () => {
    const feed = await seedFeed();
    await seedItem(feed, 1, 1000);
    await seedItem(feed, 2, 3000);
    await mutate("mark-all-as-read", { s: READING_LIST, ts: "2000000" });
    expect(await get(unread)).toMatchObject({
      items: [{ title: "Article 2" }],
    });
  });
});

/** Cross D1's binding limit, including a duplicate, an unknown and an inaccessible Item. */
async function bulkRequest() {
  const feed = await seedFeed();
  const ids = Array.from({ length: 101 }, (_, i) =>
    i.toString(16).padStart(64, "0"),
  );
  await env.DB.prepare(`INSERT INTO items (id, feed_id, title, content)
    SELECT value, ?, 'Visible', '<p>Body</p>' FROM json_each(?)`)
    .bind(feed, JSON.stringify(ids))
    .run();
  const hidden = await seedItem(await seedFeed({ userId: null }), 1000);
  const form = new URLSearchParams();
  for (const id of [...ids, ids[0], "f".repeat(64), hidden]) {
    form.append("i", id);
  }
  return { ids, form };
}

describe("bulk Item IDs", () => {
  it("returns each accessible Item once across batches", async () => {
    const { ids, form } = await bulkRequest();
    const response = await post("stream/items/contents", form);
    expect(response.status).toBe(200);
    const result = await response.json<{
      id: string;
      items: Array<{ id: string }>;
    }>();
    expect(result.id).toBe(READING_LIST);
    expect(result.items.map((item) => item.id).sort()).toEqual(
      ids.map((id) => ITEM + id),
    );
    expect(result.items[0]).toMatchObject({
      title: "Visible",
      summary: { content: "<p>Body</p>" },
    });
  });

  it("writes read receipts for exactly the accessible Items across batches", async () => {
    const { ids, form } = await bulkRequest();
    form.set("a", READ);
    await mutate("edit-tag", form);
    const result = await env.DB.prepare(`SELECT item_id FROM item_state
      WHERE user_id = ? AND is_read = 1 AND read_at IS NOT NULL ORDER BY item_id`)
      .bind("dev-user-id")
      .all<{ item_id: string }>();
    expect(result.results.map((row) => row.item_id)).toEqual(ids);
  });
});

it("isolates Subscriptions, Items, and Item State between Users sharing a Feed", async () => {
  const db = getDb(env.DB);
  await db
    .insert(users)
    .values({ id: "other", email: "other@localhost", createdAt: 1 });
  await seedToken(OTHER_TOKEN, "other");
  const feedId = await seedFeed({ folder: "Owner folder" });
  await db.insert(subscriptions).values({
    id: "other-sub",
    userId: "other",
    feedId,
    folder: "Other folder",
  });
  const shared = await seedItem(feedId);
  const privateId = await seedItem(await seedFeed(), 2);
  await mutate("edit-tag", { i: shared, a: STARRED });

  expect(await get("stream/contents", OTHER_TOKEN)).toMatchObject({
    items: [{ id: ITEM + shared, categories: [READING_LIST] }],
  });
  expect(await get("subscription/list", OTHER_TOKEN)).toMatchObject({
    subscriptions: [
      {
        categories: [
          { id: "user/-/label/Other folder", label: "Other folder" },
        ],
      },
    ],
  });
  expect(
    await get(`stream/items/contents?i=${privateId}`, OTHER_TOKEN),
  ).toMatchObject({ items: [] });

  const theirs = await seedItem(feedId, 3);
  await db.insert(itemState).values(
    [shared, theirs].map((itemId) => ({
      itemId,
      userId: "other",
      isStarred: 1,
      isRead: 0,
    })),
  );
  expect((await saveRead(shared, true)).status).toBe(200);
  expect(await (await fetchApi(reader)).json()).toMatchObject({
    items: [{ id: shared, isRead: true }],
  });
  expect((await saveRead(theirs, true)).status).toBe(404);
  expect(await get(unread, OTHER_TOKEN)).toMatchObject({
    items: [{ id: ITEM + theirs }, { id: ITEM + shared }],
  });
  await mutate("subscription/edit", { ac: "unsubscribe", s: "feed/" + feedId });
  expect(await (await fetchApi(reader)).json()).toEqual({ items: [] });
  expect((await saveRead(shared, false)).status).toBe(404);
});

describe("GReader request validation", () => {
  it.each([
    "stream/contents?n=0",
    "stream/contents?n=not-a-number",
    "stream/contents?ot=not-a-number",
    "stream/items/ids?n=10001",
  ])("rejects malformed parameters at %s", async (path) => {
    const res = await fetchApi(`/reader/api/0/${path}`, { headers: auth() });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Bad request" });
  });

  it.each([
    ["subscription/edit", { ac: "subscribe" }],
    ["edit-tag", { a: READ }],
    ["mark-all-as-read", {}],
    ["subscription/quickadd", {}],
  ])("rejects a malformed form at %s", async (path, body) => {
    expect((await post(path, body)).status).toBe(400);
  });
});
