import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { getDb } from "../src/lib/db";
import { items, itemState, users } from "../src/db/schema";
import { fetchApi, resetDashboard, seedFeed } from "./fixtures/api";

const DAY = 86_400_000;

beforeEach(resetDashboard);

it("limits rolling seven-day totals to current Subscriptions, including deactivated Feeds", async () => {
  const db = getDb(env.DB);
  const now = Date.now();
  await db
    .insert(users)
    .values({ id: "other", email: "other@example.org", createdAt: 1 });
  const active = await seedFeed({ consecutiveErrors: 2 });
  const inactive = await seedFeed({ deactivatedAt: now - DAY });
  const other = await seedFeed({ userId: "other", consecutiveErrors: 3 });

  await db.insert(items).values([
    { id: "recent", feedId: active, fetchedAt: now - DAY },
    { id: "old", feedId: active, fetchedAt: now - 8 * DAY },
    { id: "inactive", feedId: inactive, fetchedAt: now - 2 * DAY },
    { id: "private", feedId: other, fetchedAt: now - DAY },
  ]);
  await db.insert(itemState).values([
    {
      itemId: "recent",
      userId: "dev-user-id",
      isRead: 1,
      readAt: now - 9 * DAY,
    },
    {
      itemId: "inactive",
      userId: "dev-user-id",
      isRead: 1,
      readAt: now - 1000,
    },
    { itemId: "private", userId: "other", isRead: 1, readAt: now - 1000 },
    // This User has an old receipt but no longer subscribes to the other Feed.
    { itemId: "private", userId: "dev-user-id", isRead: 1, readAt: now - DAY },
  ]);

  const response = await fetchApi("/app/api/overview");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    feedCount: 2,
    activeFeedCount: 1,
    deactivatedFeedCount: 1,
    newItemsLast7Days: 2,
    markedReadLast7Days: 1,
    attention: { total: 2, failing: 1, autoDeactivated: 1 },
  });
});
