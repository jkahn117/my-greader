import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import {
  itemFullText,
  items,
  itemState,
  subscriptions,
  users,
} from "../src/db/schema";
import { MAX_ARTICLE_BYTES } from "../src/feed/article";
import { processFullText } from "../src/feed/full-text-jobs";
import { getDb } from "../src/lib/db";
import { resetDashboard, seedFeed } from "./fixtures/api";

const id = "a".repeat(64);
const url = "https://example.org/story?private=token";
const excerpt = "<p>A short excerpt.</p>";
const story = `<article><p>A longer <strong>café</strong> story with a <a href="notes">reference</a>.</p>
  <p hidden>PRIVATE</p><script>PRIVATE</script></article>`;

beforeEach(async () => {
  await resetDashboard();
  const db = getDb(env.DB);
  const feedId = await seedFeed({ id: "feed" });
  await db.insert(items).values({ id, feedId, url, content: excerpt });
  await db
    .insert(itemState)
    .values({ itemId: id, userId: "dev-user-id", isStarred: 1 });
  await db.insert(itemFullText).values({ itemId: id, createdAt: 1 });
});

function stored() {
  return getDb(env.DB).select().from(itemFullText).get();
}

function page(body = story) {
  return new Response(body, { headers: { "Content-Type": "text/html" } });
}

it("keeps one formatted result when another subscriber's star remains, without modifying the Feed body", async () => {
  const db = getDb(env.DB);
  await db
    .insert(users)
    .values({ id: "other", email: "other@example.org", createdAt: 1 });
  await db
    .insert(subscriptions)
    .values({ id: "other", userId: "other", feedId: "feed" });
  await db
    .insert(itemState)
    .values({ itemId: id, userId: "other", isStarred: 1 });

  const request = vi.fn(async (link: string) => {
    if (link === url) {
      return Response.redirect("https://example.org/final/story");
    }
    await env.DB.exec(
      "UPDATE item_state SET is_starred = 0 WHERE user_id = 'dev-user-id'",
    );
    return page(
      `<html><head><title>PRIVATE</title></head><body>${story}</body></html>`,
    );
  });
  await processFullText(env.DB, id, request);
  expect(await processFullText(env.DB, id, request)).toBe("ack");
  expect(request.mock.calls.map(([link]) => link)).toEqual([
    url,
    "https://example.org/final/story",
  ]);
  const row = await stored();
  expect(row).toMatchObject({
    status: "completed",
    attempts: 1,
    claimId: null,
    claimExpiresAt: null,
    diagnostic: null,
    completedAt: expect.any(Number),
    contentBytes: new TextEncoder().encode(row?.content ?? "").length,
  });
  expect(row?.content).toContain("<strong>café</strong>");
  expect(row?.content).toContain('href="https://example.org/final/notes"');
  expect(row?.content).not.toContain("PRIVATE");
  expect(await db.select().from(items).get()).toMatchObject({
    content: excerpt,
  });
});

it("does not combine a former subscriber's star with another User's Subscription", async () => {
  const db = getDb(env.DB);
  await db
    .insert(users)
    .values({ id: "other", email: "other@example.org", createdAt: 1 });
  await env.DB.exec("UPDATE subscriptions SET user_id = 'other'");
  const request = vi.fn(async () => page());
  await processFullText(env.DB, id, request);
  expect(request).not.toHaveBeenCalled();
  expect(await stored()).toMatchObject({ status: "skipped", attempts: 0 });
});

it.each([
  ["unstar", "UPDATE item_state SET is_starred = 0", 200],
  ["unsubscribe", "DELETE FROM subscriptions", 503],
] as const)(
  "discards the outcome after a concurrent %s",
  async (_, change, status) => {
    const outcome = await processFullText(env.DB, id, async () => {
      await env.DB.exec(change);
      return status === 200 ? page() : new Response(null, { status });
    });
    expect(outcome).toBe("ack");
    expect(await stored()).toMatchObject({
      status: "skipped",
      claimId: null,
      content: null,
      contentBytes: null,
    });
  },
);

it("cascades deletion and ignores late results and deliveries", async () => {
  const request = vi.fn(async () => {
    await env.DB.exec("DELETE FROM items");
    return page();
  });
  await processFullText(env.DB, id, request);
  await processFullText(env.DB, id, request);
  expect(request).toHaveBeenCalledTimes(1);
  expect(await stored()).toBeUndefined();
});

it("ignores active duplicates, reclaims an expired lease and fences the old response", async () => {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const first = processFullText(
    env.DB,
    id,
    () => {
      started.resolve();
      return response.promise;
    },
    () => 1,
  );
  await started.promise;

  // Finish the old request while the replacement still owns a live claim.
  const request = vi.fn(async () => {
    response.resolve(new Response(null, { status: 500 }));
    await first;
    return page();
  });
  await processFullText(env.DB, id, request, () => 2);
  await processFullText(env.DB, id, request, () => 600_000);
  expect(request).toHaveBeenCalledTimes(1);
  expect(await first).toBe("ack");
  expect(await stored()).toMatchObject({
    status: "completed",
    attempts: 2,
    completedAt: 600_000,
  });
});

it("rejects a result after lease expiry even without a new owner and closes the last attempt on replay", async () => {
  await env.DB.exec("UPDATE item_full_text SET attempts = 2");
  let now = 1;
  const request = vi.fn(async () => {
    now = 600_000;
    return page();
  });
  await processFullText(env.DB, id, request, () => now);
  expect(await stored()).toMatchObject({ status: "processing", content: null });
  await processFullText(env.DB, id, request, () => now);
  expect(request).toHaveBeenCalledTimes(1);
  expect(await stored()).toMatchObject({
    status: "failed",
    attempts: 3,
    claimId: null,
  });
});

it("bounds transient failures without storing the private URL or exception", async () => {
  const request = vi.fn(async () => {
    throw new Error(`PRIVATE ${url}`);
  });
  expect(await processFullText(env.DB, id, request)).toBe("retry");
  expect(await stored()).toMatchObject({
    status: "pending",
    completedAt: null,
    claimId: null,
  });
  expect(await processFullText(env.DB, id, request)).toBe("retry");
  expect(await processFullText(env.DB, id, request)).toBe("ack");
  await processFullText(env.DB, id, request);
  expect(request).toHaveBeenCalledTimes(3);
  expect(await stored()).toMatchObject({
    status: "failed",
    attempts: 3,
    content: null,
    diagnostic: "Article request failed",
  });
});

it("pins redirects to the Item hostname", async () => {
  const request = vi.fn(async () =>
    Response.redirect("https://other.org/private"),
  );
  await processFullText(env.DB, id, request);
  expect(request).toHaveBeenCalledTimes(1);
  expect(await stored()).toMatchObject({
    status: "failed",
    diagnostic: "Article destination not approved",
    content: null,
  });
});

it.each([
  "<article>Subscribe to continue reading this story.</article>",
  "<article>Here is the introduction. This article is available to subscribers only.</article>",
  "<article>A longer excerpt. Read more</article>",
  "<article><p>Less text.</p></article>",
])("rejects a restricted or poorer article: %s", async (body) => {
  await processFullText(env.DB, id, async () => page(body));
  expect(await stored()).toMatchObject({
    status: "failed",
    diagnostic: "Article incomplete or access restricted",
    content: null,
  });
});

it("rejects HTML that exceeds the UTF-8 budget only after extraction", async () => {
  const text = "é".repeat(MAX_ARTICLE_BYTES / 2 - 1);
  await processFullText(env.DB, id, async () => new Response(text));
  expect(await stored()).toMatchObject({
    status: "failed",
    diagnostic: "Extracted article exceeds the 524288-byte limit",
    content: null,
    contentBytes: null,
  });
});
