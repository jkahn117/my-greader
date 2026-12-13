// GReader protocol tests modelled on the FreshRSS GReader test suite.
// Each section mirrors a FreshRSS test group: auth, subscriptions, streams, tagging.
// Tests run against the real Worker + in-memory D1 via @cloudflare/vitest-plugin.

import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { array, number, object, optional, parse, string } from "valibot";
import type { GenericSchema, InferOutput } from "valibot";
import worker from "../src/index";
import { getDb } from "../src/lib/db";
import {
  apiTokens,
  feeds,
  items,
  subscriptions,
  users,
} from "../src/db/schema";
import { deriveItemId, sha256 } from "../src/lib/crypto";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TOKEN = "test-hardcoded-token";

const OTHER_TOKEN = "other-hardcoded-token";

const BASE = "http://localhost";

const userInfoSchema = object({
  userId: string(),
  userEmail: string(),
  userProfileId: string(),
});

const categorySchema = object({
  id: string(),
  label: optional(string()),
});

const subscriptionSchema = object({
  id: string(),
  title: string(),
  htmlUrl: string(),
  url: string(),
  categories: array(categorySchema),
});

const subscriptionListSchema = object({
  subscriptions: array(subscriptionSchema),
});

const streamItemSchema = object({
  id: string(),
  title: string(),
  summary: object({ content: string() }),
  origin: object({
    streamId: string(),
    title: string(),
    htmlUrl: string(),
  }),
  categories: array(string()),
});

const streamContentsSchema = object({
  items: array(streamItemSchema),
  continuation: optional(string()),
});

const itemRefsSchema = object({
  itemRefs: array(
    object({
      id: string(),
      timestampUsec: string(),
    }),
  ),
  continuation: optional(string()),
});

const tagListSchema = object({
  tags: array(object({ id: string() })),
});

const quickaddSchema = object({
  numResults: number(),
  query: string(),
  streamId: string(),
});

/** Parses an HTTP response against the GReader wire contract used by the test. */
async function parseJson<TSchema extends GenericSchema>(
  response: Response,
  schema: TSchema,
): Promise<InferOutput<TSchema>> {
  return parse(schema, await response.json());
}

async function fetch(path: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(`${BASE}${path}`, init);
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, env, ctx);
  await waitOnExecutionContext(ctx);

  return res;
}

function authHeaders(token = TOKEN) {
  return { Authorization: `GoogleLogin auth=${token}` } satisfies Record<
    string,
    string
  >;
}

function formBody(params: Record<string, string>): BodyInit {
  return new URLSearchParams(params).toString();
}

// Seeds a feed + item directly into D1 for stream tests
async function seedFeed(opts: {
  feedUrl: string;
  title: string;
  itemGuid: string;
  itemTitle: string;
  publishedAt?: number;
}) {
  const db = getDb(env.DB);
  const feedId = crypto.randomUUID();
  const itemId = await deriveItemId(opts.itemGuid);

  await db.insert(feeds).values({
    id: feedId,
    feedUrl: opts.feedUrl,
    title: opts.title,
    htmlUrl: `https://${new URL(opts.feedUrl).hostname}`,
  });
  await db.insert(items).values({
    id: itemId,
    feedId,
    title: opts.itemTitle,
    url: opts.itemGuid,
    content: `<p>${opts.itemTitle}</p>`,
    publishedAt: opts.publishedAt ?? Date.now(),
    fetchedAt: Date.now(),
  });

  return { feedId, itemId };
}

async function subscribeUser(userId: string, feedId: string, folder?: string) {
  const db = getDb(env.DB);
  await db
    .insert(subscriptions)
    .values({
      id: crypto.randomUUID(),
      userId,
      feedId,
      folder: folder ?? null,
    })
    .onConflictDoNothing();
}

// ---------------------------------------------------------------------------
// Reset DB between tests and seed the hardcoded dev user
// ---------------------------------------------------------------------------

beforeEach(async () => {
  await env.DB.exec("DELETE FROM item_state");
  await env.DB.exec("DELETE FROM api_tokens");
  await env.DB.exec("DELETE FROM subscriptions");
  await env.DB.exec("DELETE FROM items");
  await env.DB.exec("DELETE FROM feeds");
  await env.DB.exec("DELETE FROM users");

  const db = getDb(env.DB);

  // Seed the test user
  await db.insert(users).values({
    id: "dev-user-id",
    email: "dev@localhost",
    createdAt: Date.now(),
  });

  // Seed a real API token so the DB-backed token middleware can authenticate
  const tokenHash = await sha256(TOKEN);
  await db.insert(apiTokens).values({
    id: "test-token-id",
    userId: "dev-user-id",
    name: "Test Token",
    tokenHash,
    createdAt: Date.now(),
  });
});

// ---------------------------------------------------------------------------
// Auth — /accounts/ClientLogin
// ---------------------------------------------------------------------------

describe("ClientLogin", () => {
  it("returns Auth token on valid credentials", async () => {
    const res = await fetch("/accounts/ClientLogin", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ Email: "user@example.com", Passwd: TOKEN }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(`Auth=${TOKEN}`);
    expect(text).toContain("SID=none");
    expect(text).toContain("LSID=none");
  });

  it("rejects wrong password with 403", async () => {
    const res = await fetch("/accounts/ClientLogin", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ Email: "user@example.com", Passwd: "wrong-token" }),
    });

    expect(res.status).toBe(403);
  });

  it.each(["/accounts/ClientLogin", "/api/greader.php/accounts/ClientLogin"])(
    "rejects invalid forms without logging submitted values at %s",
    async (path) => {
      const form = {
        Passwd: "dummy-clientlogin-token",
        Email: "malformed-clientlogin-email",
        service: "dummy-clientlogin-service",
        ExtraCredential: "dummy-extra-credential",
      };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const res = await fetch(path, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            // Keep these cases out of the shared limiter bucket.
            "CF-Connecting-IP": "192.0.2.80",
          },
          body: formBody(form),
        });

        expect(res.status).toBe(403);
        expect(await res.text()).toBe("BadAuthentication");
        expect(warn).toHaveBeenCalledTimes(1);
        const lines = JSON.stringify(warn.mock.calls);
        for (const [field, value] of Object.entries(form)) {
          expect(lines.includes(value), `${field} value is logged`).toBe(false);
        }
        const warning: unknown = JSON.parse(String(warn.mock.calls[0]?.[0]));
        expect(warning).toMatchObject({
          message: "ClientLogin bad request",
          path,
          invalidFields: ["Email"],
        });
        expect(warning).not.toHaveProperty("errors");
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("rejects missing password with 400", async () => {
    const res = await fetch("/accounts/ClientLogin", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ Email: "user@example.com", Passwd: "" }),
    });

    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Auth middleware — protected routes
// ---------------------------------------------------------------------------

describe("Token middleware", () => {
  it("rejects requests without Authorization header", async () => {
    const res = await fetch("/reader/api/0/user-info");
    expect(res.status).toBe(401);
  });

  it("rejects wrong token", async () => {
    const res = await fetch("/reader/api/0/user-info", {
      headers: { Authorization: "GoogleLogin auth=bad-token" },
    });

    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// user-info
// ---------------------------------------------------------------------------

describe("user-info", () => {
  it("returns userId and email", async () => {
    const res = await fetch("/reader/api/0/user-info", {
      headers: authHeaders(),
    });

    const body = await parseJson(res, userInfoSchema);

    expect(res.status).toBe(200);
    expect(body).toHaveProperty("userId");
    expect(body).toHaveProperty("userEmail");
    expect(body.userId).toBe(body.userProfileId);
  });
});

// ---------------------------------------------------------------------------
// subscription/list
// ---------------------------------------------------------------------------

describe("subscription/list", () => {
  it("returns empty array when no subscriptions", async () => {
    const res = await fetch("/reader/api/0/subscription/list", {
      headers: authHeaders(),
    });

    const body = await parseJson(res, subscriptionListSchema);

    expect(res.status).toBe(200);
    expect(body.subscriptions).toEqual([]);
  });

  it("returns subscription with correct shape", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Example Feed",
      itemGuid: "https://example.com/article-1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId, "Tech");

    const res = await fetch("/reader/api/0/subscription/list", {
      headers: authHeaders(),
    });

    const body = await parseJson(res, subscriptionListSchema);

    expect(res.status).toBe(200);
    expect(body.subscriptions).toHaveLength(1);

    const sub = body.subscriptions[0];
    expect(sub.id).toBe(`feed/${feedId}`);
    expect(sub.title).toBe("Example Feed");
    expect(sub.url).toBe("https://example.com/feed.xml");
    expect(sub.categories).toEqual([
      { id: "user/-/label/Tech", label: "Tech" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// subscription/edit
// ---------------------------------------------------------------------------

describe("subscription/edit", () => {
  it("subscribes to a new feed", async () => {
    const res = await fetch("/reader/api/0/subscription/edit", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        ac: "subscribe",
        s: "feed/https://example.com/feed.xml",
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");

    // Verify subscription was created
    const list = await fetch("/reader/api/0/subscription/list", {
      headers: authHeaders(),
    });

    const body = await parseJson(list, subscriptionListSchema);
    expect(body.subscriptions).toHaveLength(1);
  });

  it("unsubscribes from a feed", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Example Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "A1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch("/reader/api/0/subscription/edit", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ ac: "unsubscribe", s: `feed/${feedId}` }),
    });

    expect(res.status).toBe(200);

    const list = await fetch("/reader/api/0/subscription/list", {
      headers: authHeaders(),
    });

    const body = await parseJson(list, subscriptionListSchema);
    expect(body.subscriptions).toHaveLength(0);
  });

  it("edits subscription title and folder", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Example Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "A1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch("/reader/api/0/subscription/edit", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        ac: "edit",
        s: `feed/${feedId}`,
        t: "My Custom Title",
        a: "user/-/label/News",
      }),
    });

    expect(res.status).toBe(200);

    const list = await fetch("/reader/api/0/subscription/list", {
      headers: authHeaders(),
    });

    const body = await parseJson(list, subscriptionListSchema);

    expect(body.subscriptions[0].title).toBe("My Custom Title");
    expect(body.subscriptions[0].categories).toEqual([
      { id: "user/-/label/News", label: "News" },
    ]);
  });

  it("accepts a bare feed URL when unsubscribing", async () => {
    const feedUrl = "https://example.com/feed.xml";

    const { feedId } = await seedFeed({
      feedUrl,
      title: "Example Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "A1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch("/reader/api/0/subscription/edit", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ ac: "unsubscribe", s: feedUrl }),
    });

    expect(res.status).toBe(200);

    const list = await fetch("/reader/api/0/subscription/list", {
      headers: authHeaders(),
    });

    expect(await list.json()).toEqual({ subscriptions: [] });
  });
});

// ---------------------------------------------------------------------------
// stream/contents
// ---------------------------------------------------------------------------

describe("stream/contents", () => {
  it.each(["contents", "items/ids"])(
    "does not emit sensitive query values for stream/%s while keeping the reader response unchanged",
    async (endpoint) => {
      const { feedId } = await seedFeed({
        feedUrl: "https://example.com/feed.xml",
        title: "Example Feed",
        itemGuid: "https://example.com/a1",
        itemTitle: "Article 1",
      });

      await subscribeUser("dev-user-id", feedId);

      const path = `/api/greader.php/reader/api/0/stream/${endpoint}?s=user/-/state/com.google/reading-list&n=1`;
      const baseline = await fetch(path, { headers: authHeaders() });
      const expected = await baseline.text();

      const log = vi.spyOn(console, "log").mockImplementation(() => {});

      try {
        const response = await fetch(
          `${path}&continuation=continuationSecret73&access_token=queryTokenSecret73`,
          { headers: authHeaders() },
        );

        expect(response.status).toBe(200);
        expect(await response.text()).toBe(expected);

        const emittedLogs = log.mock.calls.flat().join("\n");
        expect(emittedLogs).toContain(`stream/${endpoint}`);
        expect(emittedLogs).toContain('"message":"GET /*"');
        expect(emittedLogs).not.toContain("continuationSecret73");
        expect(emittedLogs).not.toContain("queryTokenSecret73");
        expect(emittedLogs).not.toContain("reading-list");
      } finally {
        log.mockRestore();
      }
    },
  );

  it("returns items for reading-list stream", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Example Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch(
      "/reader/api/0/stream/contents?s=user/-/state/com.google/reading-list",
      { headers: authHeaders() },
    );

    const body = await parseJson(res, streamContentsSchema);

    expect(res.status).toBe(200);
    expect(body.items).toHaveLength(1);

    const item = body.items[0];
    expect(item.id).toMatch(/^tag:google\.com,2005:reader\/item\//);
    expect(item.title).toBe("Article 1");
    expect(item).toHaveProperty("summary");
    expect(item).toHaveProperty("origin");
    expect(item).toHaveProperty("categories");
    expect(item.categories).toContain("user/-/state/com.google/reading-list");
  });

  it("excludes read items when xt=com.google/read", async () => {
    const { feedId, itemId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    // Mark as read
    await fetch("/reader/api/0/edit-tag", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        i: `tag:google.com,2005:reader/item/${itemId}`,
        a: "user/-/state/com.google/read",
      }),
    });

    const res = await fetch(
      "/reader/api/0/stream/contents?s=user/-/state/com.google/reading-list&xt=user/-/state/com.google/read",
      { headers: authHeaders() },
    );

    const body = await parseJson(res, streamContentsSchema);
    expect(body.items).toHaveLength(0);
  });

  it("returns continuation token when more items exist", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
      publishedAt: Date.now() - 1000,
    });

    await subscribeUser("dev-user-id", feedId);

    // Seed a second item
    const db = getDb(env.DB);
    const itemId2 = await deriveItemId("https://example.com/a2");
    await db.insert(items).values({
      id: itemId2,
      feedId,
      title: "Article 2",
      url: "https://example.com/a2",
      content: "<p>2</p>",
      publishedAt: Date.now() - 2000,
      fetchedAt: Date.now(),
    });

    const res = await fetch(
      "/reader/api/0/stream/contents?s=user/-/state/com.google/reading-list&n=1",
      { headers: authHeaders() },
    );

    const body = await parseJson(res, streamContentsSchema);

    expect(body.items).toHaveLength(1);
    expect(body.continuation).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// stream/items/ids
// ---------------------------------------------------------------------------

describe("stream/items/ids", () => {
  it("returns itemRefs with id and timestampUsec", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch(
      "/reader/api/0/stream/items/ids?s=user/-/state/com.google/reading-list",
      { headers: authHeaders() },
    );

    const body = await parseJson(res, itemRefsSchema);

    expect(res.status).toBe(200);
    expect(body.itemRefs).toHaveLength(1);
    expect(body.itemRefs[0]).toHaveProperty("id");
    expect(body.itemRefs[0]).toHaveProperty("timestampUsec");
    // timestampUsec must be a string representation of a number
    expect(Number(body.itemRefs[0].timestampUsec)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// edit-tag
// ---------------------------------------------------------------------------

describe("edit-tag", () => {
  it("marks an item as read", async () => {
    const { feedId, itemId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch("/reader/api/0/edit-tag", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        i: `tag:google.com,2005:reader/item/${itemId}`,
        a: "user/-/state/com.google/read",
      }),
    });

    expect(res.status).toBe(200);

    // Item should now be excluded from unread stream
    const stream = await fetch(
      "/reader/api/0/stream/contents?xt=user/-/state/com.google/read",
      {
        headers: authHeaders(),
      },
    );

    const body = await parseJson(stream, streamContentsSchema);
    expect(body.items).toHaveLength(0);
  });

  it("marks an item as starred", async () => {
    const { feedId, itemId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    await fetch("/reader/api/0/edit-tag", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        i: `tag:google.com,2005:reader/item/${itemId}`,
        a: "user/-/state/com.google/starred",
      }),
    });

    // Starred stream should contain the item
    const stream = await fetch(
      "/reader/api/0/stream/contents?s=user/-/state/com.google/starred",
      {
        headers: authHeaders(),
      },
    );

    const body = await parseJson(stream, streamContentsSchema);

    expect(body.items).toHaveLength(1);
    expect(body.items[0].categories).toContain(
      "user/-/state/com.google/starred",
    );
  });

  it("removes read and starred state", async () => {
    const { feedId, itemId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    for (const tag of [
      "user/-/state/com.google/read",
      "user/-/state/com.google/starred",
    ]) {
      await fetch("/reader/api/0/edit-tag", {
        method: "POST",
        headers: {
          ...authHeaders(),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: formBody({ i: itemId, a: tag }),
      });

      const res = await fetch("/reader/api/0/edit-tag", {
        method: "POST",
        headers: {
          ...authHeaders(),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: formBody({ i: itemId, r: tag }),
      });

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("OK");
    }

    const unread = await fetch(
      "/reader/api/0/stream/contents?xt=user/-/state/com.google/read",
      { headers: authHeaders() },
    );

    const unreadBody = await parseJson(unread, streamContentsSchema);
    expect(unreadBody.items).toHaveLength(1);

    const starred = await fetch(
      "/reader/api/0/stream/contents?s=user/-/state/com.google/starred",
      { headers: authHeaders() },
    );

    const starredBody = await parseJson(starred, streamContentsSchema);
    expect(starredBody.items).toEqual([]);
  });

  it("accepts short item ID form (without tag prefix)", async () => {
    const { feedId, itemId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch("/reader/api/0/edit-tag", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ i: itemId, a: "user/-/state/com.google/read" }),
    });

    expect(res.status).toBe(200);
  });

  it("does not change Item State for an unsubscribed Feed", async () => {
    const { feedId, itemId } = await seedFeed({
      feedUrl: "https://other.example.com/feed.xml",
      title: "Other Feed",
      itemGuid: "https://other.example.com/a1",
      itemTitle: "Other article",
    });

    const res = await fetch("/reader/api/0/edit-tag", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        i: itemId,
        a: "user/-/state/com.google/starred",
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");

    await subscribeUser("dev-user-id", feedId);

    const starred = await fetch(
      "/reader/api/0/stream/contents?s=user/-/state/com.google/starred",
      { headers: authHeaders() },
    );

    const body = await parseJson(starred, streamContentsSchema);
    expect(body.items).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// mark-all-as-read
// ---------------------------------------------------------------------------

describe("mark-all-as-read", () => {
  it("marks all items in reading-list as read", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch("/reader/api/0/mark-all-as-read", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ s: "user/-/state/com.google/reading-list" }),
    });

    expect(res.status).toBe(200);

    const stream = await fetch(
      "/reader/api/0/stream/contents?xt=user/-/state/com.google/read",
      {
        headers: authHeaders(),
      },
    );

    const body = await parseJson(stream, streamContentsSchema);
    expect(body.items).toHaveLength(0);
  });

  it("marks all items in a specific feed as read", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    const other = await seedFeed({
      feedUrl: "https://other.example.com/feed.xml",
      title: "Other",
      itemGuid: "https://other.example.com/b1",
      itemTitle: "Other article",
    });

    await subscribeUser("dev-user-id", feedId);
    await subscribeUser("dev-user-id", other.feedId);

    const res = await fetch("/reader/api/0/mark-all-as-read", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ s: `feed/${feedId}` }),
    });

    expect(res.status).toBe(200);

    const unread = await fetch(
      "/reader/api/0/stream/contents?xt=user/-/state/com.google/read",
      { headers: authHeaders() },
    );

    const unreadBody = await parseJson(unread, streamContentsSchema);

    expect(unreadBody.items).toHaveLength(1);
    expect(unreadBody.items[0].title).toBe("Other article");
  });

  it("marks all Items in a Folder as read", async () => {
    const tech = await seedFeed({
      feedUrl: "https://tech.example.com/feed.xml",
      title: "Tech",
      itemGuid: "https://tech.example.com/a1",
      itemTitle: "Tech article",
    });

    const news = await seedFeed({
      feedUrl: "https://news.example.com/feed.xml",
      title: "News",
      itemGuid: "https://news.example.com/a1",
      itemTitle: "News article",
    });

    await subscribeUser("dev-user-id", tech.feedId, "Tech");
    await subscribeUser("dev-user-id", news.feedId, "News");

    const res = await fetch("/reader/api/0/mark-all-as-read", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ s: "user/-/label/Tech" }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");

    const unread = await fetch(
      "/reader/api/0/stream/contents?xt=user/-/state/com.google/read",
      { headers: authHeaders() },
    );

    const body = await parseJson(unread, streamContentsSchema);
    expect(body.items.map((item) => item.title)).toEqual(["News article"]);
  });

  it("keeps the compatible no-op response for a starred Stream", async () => {
    const { feedId, itemId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Starred article",
    });

    await subscribeUser("dev-user-id", feedId);
    await fetch("/reader/api/0/edit-tag", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        i: itemId,
        a: "user/-/state/com.google/starred",
      }),
    });

    const res = await fetch("/reader/api/0/mark-all-as-read", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ s: "user/-/state/com.google/starred" }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");

    const unread = await fetch(
      "/reader/api/0/stream/contents?s=user/-/state/com.google/starred&xt=user/-/state/com.google/read",
      { headers: authHeaders() },
    );

    const body = await parseJson(unread, streamContentsSchema);
    expect(body.items.map((item) => item.title)).toEqual(["Starred article"]);
  });

  it("keeps the compatible no-op response for an unsupported Stream", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Unread article",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch("/reader/api/0/mark-all-as-read", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ s: "user/-/state/com.google/read" }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");

    const unread = await fetch(
      "/reader/api/0/stream/contents?xt=user/-/state/com.google/read",
      { headers: authHeaders() },
    );

    const body = await parseJson(unread, streamContentsSchema);
    expect(body.items.map((item) => item.title)).toEqual(["Unread article"]);
  });

  it("does not mark Items in an unsubscribed Feed", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://other.example.com/feed.xml",
      title: "Other Feed",
      itemGuid: "https://other.example.com/a1",
      itemTitle: "Other article",
    });

    const res = await fetch("/reader/api/0/mark-all-as-read", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ s: `feed/${feedId}` }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");

    await subscribeUser("dev-user-id", feedId);

    const unread = await fetch(
      "/reader/api/0/stream/contents?xt=user/-/state/com.google/read",
      { headers: authHeaders() },
    );

    const body = await parseJson(unread, streamContentsSchema);
    expect(body.items.map((item) => item.title)).toEqual(["Other article"]);
  });

  it("respects ts cutoff so newer items stay unread", async () => {
    const now = Date.now();

    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/old",
      itemTitle: "Old",
      publishedAt: now - 10_000,
    });

    await subscribeUser("dev-user-id", feedId);

    const db = getDb(env.DB);
    const newId = await deriveItemId("https://example.com/new");
    await db.insert(items).values({
      id: newId,
      feedId,
      title: "New",
      url: "https://example.com/new",
      content: "<p>new</p>",
      publishedAt: now,
      fetchedAt: now,
    });

    await fetch("/reader/api/0/mark-all-as-read", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        s: "user/-/state/com.google/reading-list",
        ts: String((now - 5000) * 1000),
      }),
    });

    const unread = await fetch(
      "/reader/api/0/stream/contents?xt=user/-/state/com.google/read",
      { headers: authHeaders() },
    );

    const unreadBody = await parseJson(unread, streamContentsSchema);

    expect(unreadBody.items.map((i) => i.title)).toEqual(["New"]);
  });
});

describe("FreshRSS prefix", () => {
  it("authenticates ClientLogin and user-info under /api/greader.php", async () => {
    const login = await fetch("/api/greader.php/accounts/ClientLogin", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ Email: "user@example.com", Passwd: TOKEN }),
    });

    expect(login.status).toBe(200);
    expect(await login.text()).toContain(`Auth=${TOKEN}`);

    const info = await fetch("/api/greader.php/reader/api/0/user-info", {
      headers: authHeaders(),
    });

    expect(info.status).toBe(200);
    const body = await parseJson(info, userInfoSchema);
    expect(body.userId).toBe("dev-user-id");
  });

  it("serves stream endpoints under /api/greader.php", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/item",
      itemTitle: "Prefixed item",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch(
      "/api/greader.php/reader/api/0/stream/contents?n=1",
      { headers: authHeaders() },
    );

    const body = await parseJson(res, streamContentsSchema);

    expect(res.status).toBe(200);
    expect(body.items.map((item) => item.title)).toEqual(["Prefixed item"]);
  });
});

describe("stream/items/contents", () => {
  it("returns items by full tag id on GET", async () => {
    const { feedId, itemId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch(
      `/reader/api/0/stream/items/contents?i=tag:google.com,2005:reader/item/${itemId}`,
      { headers: authHeaders() },
    );

    const body = await parseJson(res, streamContentsSchema);

    expect(res.status).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].title).toBe("Article 1");
    expect(body.items[0].id).toBe(`tag:google.com,2005:reader/item/${itemId}`);
  });

  it("accepts short hex ids on POST", async () => {
    const { feedId, itemId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Article 1",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch("/reader/api/0/stream/items/contents", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ i: itemId }),
    });

    const body = await parseJson(res, streamContentsSchema);
    expect(res.status).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].title).toBe("Article 1");
  });

  it("does not return items from feeds the user is not subscribed to", async () => {
    const { itemId } = await seedFeed({
      feedUrl: "https://other.example.com/feed.xml",
      title: "Other",
      itemGuid: "https://other.example.com/secret",
      itemTitle: "Secret",
    });

    const res = await fetch(`/reader/api/0/stream/items/contents?i=${itemId}`, {
      headers: authHeaders(),
    });

    const body = await parseJson(res, streamContentsSchema);
    expect(body.items).toEqual([]);
  });
});

describe("stream continuation", () => {
  it("page 2 via c= returns the remaining items with no overlap", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "Newest",
      publishedAt: 3000,
    });

    await subscribeUser("dev-user-id", feedId);

    const db = getDb(env.DB);
    await db.insert(items).values([
      {
        id: await deriveItemId("https://example.com/a2"),
        feedId,
        title: "Middle",
        url: "https://example.com/a2",
        content: "<p>2</p>",
        publishedAt: 2000,
        fetchedAt: 2000,
      },
      {
        id: await deriveItemId("https://example.com/a3"),
        feedId,
        title: "Oldest",
        url: "https://example.com/a3",
        content: "<p>3</p>",
        publishedAt: 1000,
        fetchedAt: 1000,
      },
    ]);

    const page1 = await fetch(
      "/reader/api/0/stream/contents?s=user/-/state/com.google/reading-list&n=2",
      { headers: authHeaders() },
    );

    const first = await parseJson(page1, streamContentsSchema);

    expect(first.items.map((i) => i.title)).toEqual(["Newest", "Middle"]);
    expect(first.continuation).toBeTruthy();

    const page2 = await fetch(
      `/reader/api/0/stream/contents?s=user/-/state/com.google/reading-list&n=2&c=${first.continuation}`,
      { headers: authHeaders() },
    );

    const second = await parseJson(page2, streamContentsSchema);

    expect(second.items.map((i) => i.title)).toEqual(["Oldest"]);
    expect(second.continuation).toBeUndefined();
  });

  it("does not skip or duplicate items that share publishedAt", async () => {
    const publishedAt = 1_700_000_000_000;

    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/same-1",
      itemTitle: "Same-1",
      publishedAt,
    });

    await subscribeUser("dev-user-id", feedId);

    const db = getDb(env.DB);
    await db.insert(items).values({
      id: await deriveItemId("https://example.com/same-2"),
      feedId,
      title: "Same-2",
      url: "https://example.com/same-2",
      content: "<p>2</p>",
      publishedAt,
      fetchedAt: publishedAt,
    });

    const titles: Array<string> = [];
    let cursor: string | undefined;

    for (let i = 0; i < 3; i++) {
      const qs = new URLSearchParams({
        s: "user/-/state/com.google/reading-list",
        n: "1",
      });

      if (cursor) {
        qs.set("c", cursor);
      }

      const res = await fetch(`/reader/api/0/stream/contents?${qs}`, {
        headers: authHeaders(),
      });

      const body = await parseJson(res, streamContentsSchema);

      titles.push(...body.items.map((item) => item.title));
      cursor = body.continuation;

      if (!cursor) {
        break;
      }
    }

    expect(titles.sort()).toEqual(["Same-1", "Same-2"]);
  });

  it("paginates item IDs with equal timestamps without gaps", async () => {
    const publishedAt = 1_700_000_000_000;

    const first = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/id-1",
      itemTitle: "ID 1",
      publishedAt,
    });

    await subscribeUser("dev-user-id", first.feedId);

    const secondId = await deriveItemId("https://example.com/id-2");
    const db = getDb(env.DB);
    await db.insert(items).values({
      id: secondId,
      feedId: first.feedId,
      title: "ID 2",
      url: "https://example.com/id-2",
      publishedAt,
      fetchedAt: publishedAt,
    });

    const ids: Array<string> = [];
    let cursor: string | undefined;

    do {
      const query = new URLSearchParams({ n: "1" });

      if (cursor) {
        query.set("c", cursor);
      }

      const res = await fetch(`/reader/api/0/stream/items/ids?${query}`, {
        headers: authHeaders(),
      });

      const body = await parseJson(res, itemRefsSchema);

      ids.push(...body.itemRefs.map((item) => item.id));
      cursor = body.continuation;
    } while (cursor);

    expect(ids.sort()).toEqual(
      [first.itemId, secondId]
        .map((id) => `tag:google.com,2005:reader/item/${id}`)
        .sort(),
    );
  });
});

describe("stream selectors", () => {
  it("filters to a single feed by ID", async () => {
    const selectedFeed = await seedFeed({
      feedUrl: "https://a.example.com/feed.xml",
      title: "A",
      itemGuid: "https://a.example.com/1",
      itemTitle: "From A",
    });

    const otherFeed = await seedFeed({
      feedUrl: "https://b.example.com/feed.xml",
      title: "B",
      itemGuid: "https://b.example.com/1",
      itemTitle: "From B",
    });

    await subscribeUser("dev-user-id", selectedFeed.feedId);
    await subscribeUser("dev-user-id", otherFeed.feedId);

    const res = await fetch(
      `/reader/api/0/stream/contents?s=feed/${selectedFeed.feedId}`,
      {
        headers: authHeaders(),
      },
    );

    const body = await parseJson(res, streamContentsSchema);
    expect(body.items.map((i) => i.title)).toEqual(["From A"]);
  });

  it("returns no Items for an unknown Feed reference", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://a.example.com/feed.xml",
      title: "A",
      itemGuid: "https://a.example.com/1",
      itemTitle: "From A",
    });

    await subscribeUser("dev-user-id", feedId);

    const res = await fetch(
      "/reader/api/0/stream/contents?s=feed/unknown-feed-id",
      { headers: authHeaders() },
    );

    const body = await parseJson(res, streamContentsSchema);
    expect(res.status).toBe(200);
    expect(body.items).toEqual([]);
  });

  it("filters to a single feed by URL", async () => {
    const feedUrl = "https://a.example.com/feed.xml";

    const selectedFeed = await seedFeed({
      feedUrl,
      title: "A",
      itemGuid: "https://a.example.com/1",
      itemTitle: "From A",
    });

    const otherFeed = await seedFeed({
      feedUrl: "https://b.example.com/feed.xml",
      title: "B",
      itemGuid: "https://b.example.com/1",
      itemTitle: "From B",
    });

    await subscribeUser("dev-user-id", selectedFeed.feedId);
    await subscribeUser("dev-user-id", otherFeed.feedId);

    const query = new URLSearchParams({ s: `feed/${feedUrl}` });

    const res = await fetch(`/reader/api/0/stream/contents?${query}`, {
      headers: authHeaders(),
    });

    const body = await parseJson(res, streamContentsSchema);
    expect(body.items.map((item) => item.title)).toEqual(["From A"]);
  });

  it("filters to a folder label", async () => {
    const tech = await seedFeed({
      feedUrl: "https://tech.example.com/feed.xml",
      title: "Tech",
      itemGuid: "https://tech.example.com/1",
      itemTitle: "Tech article",
    });

    const news = await seedFeed({
      feedUrl: "https://news.example.com/feed.xml",
      title: "News",
      itemGuid: "https://news.example.com/1",
      itemTitle: "News article",
    });

    await subscribeUser("dev-user-id", tech.feedId, "Tech");
    await subscribeUser("dev-user-id", news.feedId, "News");

    const res = await fetch(
      "/reader/api/0/stream/contents?s=user/-/label/Tech",
      { headers: authHeaders() },
    );

    const body = await parseJson(res, streamContentsSchema);
    expect(body.items.map((i) => i.title)).toEqual(["Tech article"]);
  });

  it("ot= excludes items older than the unix timestamp", async () => {
    const now = Date.now();

    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/old",
      itemTitle: "Old",
      publishedAt: now - 60_000,
    });

    await subscribeUser("dev-user-id", feedId);

    const db = getDb(env.DB);
    await db.insert(items).values({
      id: await deriveItemId("https://example.com/new"),
      feedId,
      title: "New",
      url: "https://example.com/new",
      content: "<p>new</p>",
      publishedAt: now,
      fetchedAt: now,
    });

    const ot = Math.floor((now - 10_000) / 1000);

    const res = await fetch(
      `/reader/api/0/stream/contents?s=user/-/state/com.google/reading-list&ot=${ot}`,
      { headers: authHeaders() },
    );

    const body = await parseJson(res, streamContentsSchema);
    expect(body.items.map((i) => i.title)).toEqual(["New"]);
  });
});

describe("tag/list", () => {
  it("returns starred plus one tag per folder", async () => {
    const { feedId } = await seedFeed({
      feedUrl: "https://example.com/feed.xml",
      title: "Feed",
      itemGuid: "https://example.com/a1",
      itemTitle: "A1",
    });

    await subscribeUser("dev-user-id", feedId, "Tech");

    const res = await fetch("/reader/api/0/tag/list", {
      headers: authHeaders(),
    });

    const body = await parseJson(res, tagListSchema);
    expect(res.status).toBe(200);
    expect(body.tags).toEqual([
      { id: "user/-/state/com.google/starred" },
      { id: "user/-/label/Tech" },
    ]);
  });
});

describe("subscription/quickadd", () => {
  it("subscribes by raw feed URL", async () => {
    const res = await fetch("/reader/api/0/subscription/quickadd", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({ quickadd: "https://example.com/feed.xml" }),
    });

    const body = await parseJson(res, quickaddSchema);

    expect(res.status).toBe(200);
    expect(body.numResults).toBe(1);
    expect(body.query).toBe("https://example.com/feed.xml");
    expect(body.streamId).toMatch(/^feed\//);

    const list = await fetch("/reader/api/0/subscription/list", {
      headers: authHeaders(),
    });

    const listed = await parseJson(list, subscriptionListSchema);
    expect(listed.subscriptions).toHaveLength(1);
  });
});

describe("GReader request validation", () => {
  it.each([
    "/reader/api/0/stream/contents?n=0",
    "/reader/api/0/stream/contents?n=not-a-number",
    "/reader/api/0/stream/contents?ot=not-a-number",
    "/reader/api/0/stream/items/ids?n=10001",
  ])("returns 400 for malformed stream parameters at %s", async (path) => {
    const res = await fetch(path, { headers: authHeaders() });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Bad request" });
  });

  it.each([
    ["/reader/api/0/subscription/edit", { ac: "subscribe" }],
    ["/reader/api/0/edit-tag", { a: "user/-/state/com.google/read" }],
    ["/reader/api/0/mark-all-as-read", {}],
    ["/reader/api/0/subscription/quickadd", {}],
  ])("returns 400 for a malformed form at %s", async (path, body) => {
    const res = await fetch(path, {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody(body),
    });

    expect(res.status).toBe(400);
  });
});

describe("per-user visibility", () => {
  it("isolates Subscriptions, Items, and Item State", async () => {
    const db = getDb(env.DB);
    await db.insert(users).values({
      id: "other-user-id",
      email: "other@localhost",
      createdAt: Date.now(),
    });
    await db.insert(apiTokens).values({
      id: "other-token-id",
      userId: "other-user-id",
      name: "Other token",
      tokenHash: await sha256(OTHER_TOKEN),
      createdAt: Date.now(),
    });

    const shared = await seedFeed({
      feedUrl: "https://shared.example/feed.xml",
      title: "Shared",
      itemGuid: "https://shared.example/item",
      itemTitle: "Shared item",
    });

    const privateFeed = await seedFeed({
      feedUrl: "https://private.example/feed.xml",
      title: "Private",
      itemGuid: "https://private.example/item",
      itemTitle: "Private item",
    });

    await subscribeUser("dev-user-id", shared.feedId, "Owner folder");
    await subscribeUser("other-user-id", shared.feedId, "Other folder");
    await subscribeUser("dev-user-id", privateFeed.feedId);

    await fetch("/reader/api/0/edit-tag", {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        i: shared.itemId,
        a: "user/-/state/com.google/starred",
      }),
    });

    const otherStream = await fetch("/reader/api/0/stream/contents", {
      headers: authHeaders(OTHER_TOKEN),
    });

    const streamBody = await parseJson(otherStream, streamContentsSchema);

    expect(streamBody.items).toHaveLength(1);
    expect(streamBody.items[0]).toMatchObject({
      title: "Shared item",
      categories: ["user/-/state/com.google/reading-list"],
    });

    const otherSubscriptions = await fetch("/reader/api/0/subscription/list", {
      headers: authHeaders(OTHER_TOKEN),
    });

    const subscriptionBody = await parseJson(
      otherSubscriptions,
      subscriptionListSchema,
    );

    expect(subscriptionBody.subscriptions).toHaveLength(1);
    expect(subscriptionBody.subscriptions[0].categories).toEqual([
      { id: "user/-/label/Other folder", label: "Other folder" },
    ]);

    const privateContents = await fetch(
      `/reader/api/0/stream/items/contents?i=${privateFeed.itemId}`,
      { headers: authHeaders(OTHER_TOKEN) },
    );

    const privateBody = await parseJson(privateContents, streamContentsSchema);
    expect(privateBody.items).toEqual([]);
  });
});
