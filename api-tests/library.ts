/** Fixed library data shared by the API suite's setup and independent expectations. */
export const library = {
  feeds: [
    {
      id: "feed-engineering-notes",
      url: "https://engineering.example.test/feed.xml",
      homeUrl: "https://engineering.example.test/",
      title: "Engineering Notes",
      folder: "Technology",
    },
    {
      id: "feed-platform-news",
      url: "https://platform.example.test/feed.xml",
      homeUrl: "https://platform.example.test/",
      title: "Platform News",
      folder: "Technology",
    },
    {
      id: "feed-weekend-essays",
      url: "https://weekend.example.test/feed.xml",
      homeUrl: "https://weekend.example.test/",
      title: "Weekend Essays",
      folder: "Reading",
    },
  ],
  items: [
    {
      id: "cf2640ffe69eafb0001f0970dbc6e6d19637f8e0eb53f0d120e5c56a9a2d1f73",
      feedId: "feed-engineering-notes",
      title: "Designing for graceful retries",
      url: "https://engineering.example.test/graceful-retries",
      content: "A practical guide to bounded retries, jitter, and idempotency.",
      author: "Mina Chen",
      publishedAt: 1_775_000_000_000,
      fetchedAt: 1_775_000_100_000,
    },
    {
      id: "9abec225cd952c17fabac83ad0a09b51fad9c4b2ab404b86ea7bee29c1ba7912",
      feedId: "feed-engineering-notes",
      title: "A small queue with strong guarantees",
      url: "https://engineering.example.test/small-queue",
      content: "Queue design notes covering ordering, delivery, and recovery.",
      author: "Ravi Patel",
      publishedAt: 1_774_913_600_000,
      fetchedAt: 1_774_913_700_000,
    },
    {
      id: "5c61e9d392f3f78b7f88730385b999e93c241f1cd9f417474de8fd1fc19b39ea",
      feedId: "feed-engineering-notes",
      title: "Tracing the slow path",
      url: "https://engineering.example.test/slow-path",
      content: "How request traces helped isolate a latency regression.",
      author: "Mina Chen",
      publishedAt: 1_774_827_200_000,
      fetchedAt: 1_774_827_300_000,
    },
    {
      id: "084f6b0b88e858a4d0f8f36a3c5a55567d529d8a6e14ecdba16af43e3fb9c73b",
      feedId: "feed-engineering-notes",
      title: "The cost of hidden coupling",
      url: "https://engineering.example.test/hidden-coupling",
      content: "A case study in making module boundaries explicit.",
      author: "Noah Williams",
      publishedAt: 1_774_740_800_000,
      fetchedAt: 1_774_740_900_000,
    },
    {
      id: "69d0799e32fc0cf86026618fcdbb59961871be3cda9eb8c9a9c1c151e77b550e",
      feedId: "feed-platform-news",
      title: "Regional capacity update",
      url: "https://platform.example.test/capacity-update",
      content: "A summary of capacity changes across the edge network.",
      author: "Platform Team",
      publishedAt: 1_774_654_400_000,
      fetchedAt: 1_774_654_500_000,
    },
    {
      id: "ea838ee990936422a7987a79fc4ddd33c00ed1e15c927b6608c007ae233e0cf3",
      feedId: "feed-platform-news",
      title: "Storage maintenance window",
      url: "https://platform.example.test/storage-maintenance",
      content: "Details and timing for the upcoming storage maintenance.",
      author: "Platform Team",
      publishedAt: 1_774_568_000_000,
      fetchedAt: 1_774_568_100_000,
    },
    {
      id: "56369e559b12d0de677f2e3dde2f642ec8c2eef128d9cccca835e1d9ab54e8b4",
      feedId: "feed-platform-news",
      title: "New metrics for cache health",
      url: "https://platform.example.test/cache-health",
      content: "Introducing cache health signals for operators.",
      author: "Elena Garcia",
      publishedAt: 1_774_481_600_000,
      fetchedAt: 1_774_481_700_000,
    },
    {
      id: "7c119ce91eb103807d5a19c8b91019c4dda010e90813b36f6a1ef7fbc46998fa",
      feedId: "feed-weekend-essays",
      title: "Walking the long way home",
      url: "https://weekend.example.test/long-way-home",
      content: "An essay about attention, place, and taking the slower route.",
      author: "Ada Brooks",
      publishedAt: 1_774_395_200_000,
      fetchedAt: 1_774_395_300_000,
    },
    {
      id: "554bddcfc7b5c68754686ee42a6c2b633eab9394100b894968d8b6de20cf53f0",
      feedId: "feed-weekend-essays",
      title: "Notes from a quiet kitchen",
      url: "https://weekend.example.test/quiet-kitchen",
      content: "A short reflection on cooking without a recipe.",
      author: "Ada Brooks",
      publishedAt: 1_774_308_800_000,
      fetchedAt: 1_774_308_900_000,
    },
    {
      id: "de5ae36c970019550402573aa8654704da66ca734ca67953fd6a1442d0b403ff",
      feedId: "feed-weekend-essays",
      title: "What the garden kept",
      url: "https://weekend.example.test/garden-kept",
      content: "Remembering a season through the plants that returned.",
      author: "Leo Martin",
      publishedAt: 1_774_222_400_000,
      fetchedAt: 1_774_222_500_000,
    },
  ],
  expected: {
    folders: ["Technology", "Reading"],
    unread: [1, 2, 3, 5, 6, 8],
    starred: [3, 8],
    secondUnread: [1, 3],
    secondStarred: [1],
  },
} as const;

/** Seeds shared library content and deliberately distinct per-User reading state. */
export async function seedLibrary(
  db: D1Database,
  firstUserId: string,
  secondUserId: string,
): Promise<void> {
  for (const feed of library.feeds) {
    await db
      .prepare(
        "INSERT INTO feeds (id, feed_url, html_url, title) VALUES (?, ?, ?, ?)",
      )
      .bind(feed.id, feed.url, feed.homeUrl, feed.title)
      .run();
  }

  for (const feed of library.feeds) {
    const users =
      feed === library.feeds[0] ? [firstUserId, secondUserId] : [firstUserId];
    for (const userId of users) {
      await db
        .prepare(
          "INSERT INTO subscriptions (id, user_id, feed_id, folder) VALUES (?, ?, ?, ?)",
        )
        .bind(`${userId}-${feed.id}`, userId, feed.id, feed.folder)
        .run();
    }
  }

  for (const item of library.items) {
    await db
      .prepare(
        "INSERT INTO items (id, feed_id, title, url, content, author, published_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        item.id,
        item.feedId,
        item.title,
        item.url,
        item.content,
        item.author,
        item.publishedAt,
        item.fetchedAt,
      )
      .run();
  }

  // Unread, unstarred Items have no state row until the first write.
  const states = [
    { userId: firstUserId, read: [0, 4, 7, 9], starred: [3, 8] },
    { userId: secondUserId, read: [0, 2], starred: [1] },
  ];
  for (const { userId, read, starred } of states) {
    for (const index of new Set([...read, ...starred])) {
      const item = library.items[index];
      await db
        .prepare(
          "INSERT INTO item_state (item_id, user_id, is_read, is_starred, read_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(
          item.id,
          userId,
          Number(read.includes(index)),
          Number(starred.includes(index)),
          read.includes(index) ? item.publishedAt : null,
        )
        .run();
    }
  }
}
