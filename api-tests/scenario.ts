import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { array, number, object, optional, string } from "valibot";
import type { loginReader } from "./client.ts";
import { library } from "./library.ts";

type User = "first" | "second";
type RequestReader = Awaited<ReturnType<typeof loginReader>>;
type Item = (typeof library.items)[number];

const readingList = "user/-/state/com.google/reading-list";
const read = "user/-/state/com.google/read";
const starred = "user/-/state/com.google/starred";
const itemPrefix = "tag:google.com,2005:reader/item/";
const folderId = (folder: string) => `user/-/label/${folder}`;

const subscriptionList = object({
  subscriptions: array(
    object({
      id: string(),
      title: string(),
      url: string(),
      htmlUrl: string(),
      categories: array(object({ id: string(), label: string() })),
    }),
  ),
});
const tagList = object({ tags: array(object({ id: string() })) });
const itemRefs = object({
  itemRefs: array(object({ id: string(), timestampUsec: string() })),
  continuation: optional(string()),
});
const itemContents = object({
  items: array(
    object({
      id: string(),
      title: string(),
      author: string(),
      published: number(),
      canonical: array(object({ href: string() })),
      summary: object({ content: string() }),
      origin: object({
        streamId: string(),
        title: string(),
        htmlUrl: string(),
      }),
      categories: array(string()),
    }),
  ),
});

/** Report the fixture and field, never arbitrary server strings in assertion diffs. */
function expectFields<T extends object>(actual: T, expected: T, step: string) {
  for (const key in expected) {
    assert.ok(
      isDeepStrictEqual(actual[key], expected[key]),
      `${step}: unexpected ${key}`,
    );
  }
}

// Sort the arrays, not sets: duplicates must fail just like missing or extra IDs.
function expectMembers(
  actual: ReadonlyArray<string>,
  expected: ReadonlyArray<string>,
  step: string,
) {
  assert.ok(
    isDeepStrictEqual([...actual].sort(), [...expected].sort()),
    `${step}: expected ${expected.length} matching entries, received ${actual.length} with different membership`,
  );
}

const itemId = (id: string) =>
  id.startsWith(itemPrefix) ? id.slice(itemPrefix.length) : id;
const report = (message: string) => process.stdout.write(`${message}\n`);

/** Verify the shared library and keep the IDs a client actually discovered. */
async function discover(request: RequestReader, user: User) {
  const feeds = user === "first" ? library.feeds : [library.feeds[0]];
  const folders =
    user === "first" ? library.expected.folders : [library.feeds[0].folder];
  const { subscriptions: subs } = await request.json(
    "subscription/list",
    subscriptionList,
  );
  expectMembers(
    subs.map((sub) => sub.id),
    feeds.map((feed) => `feed/${feed.id}`),
    "subscription/list Feed IDs",
  );
  const streams = feeds.map((feed) => {
    const sub = subs.find((sub) => sub.id === `feed/${feed.id}`);
    assert.ok(
      typeof sub?.id === "string",
      `subscription/list missing ${feed.title}`,
    );
    expectFields(
      {
        title: sub.title,
        url: sub.url,
        htmlUrl: sub.htmlUrl,
        categories: sub.categories,
      },
      {
        title: feed.title,
        url: feed.url,
        htmlUrl: feed.homeUrl,
        categories: [{ id: folderId(feed.folder), label: feed.folder }],
      },
      `subscription/list ${feed.title}`,
    );
    return { feed, stream: sub.id };
  });

  const { tags: tagRows } = await request.json("tag/list", tagList);
  expectMembers(
    tagRows.map((tag) => tag.id),
    [starred, ...folders.map(folderId)],
    "tag/list IDs",
  );
  const tag = (id: string) => {
    const found = tagRows.find((row) => row.id === id)?.id;
    assert.ok(typeof found === "string", `tag/list missing ${id}`);
    return found;
  };
  return {
    streams,
    folders: folders.map((name) => ({ name, stream: tag(folderId(name)) })),
    starredStream: tag(starred),
  };
}

/** Check exact membership before handing raw response IDs to the next request. */
async function streamIds(
  request: RequestReader,
  stream: string,
  expected: ReadonlyArray<Item>,
  excludeRead = false,
) {
  const query = new URLSearchParams({ s: stream });
  if (excludeRead) {
    query.set("xt", read);
  }
  const endpoint = `stream/items/ids?${query}`;
  const { itemRefs: refs, continuation } = await request.json(
    endpoint,
    itemRefs,
  );
  assert.ok(
    continuation === undefined,
    `${endpoint}: expected the whole fixture in one response`,
  );
  expectMembers(
    refs.map((ref) => itemId(ref.id)),
    expected.map((item) => item.id),
    `${endpoint} membership`,
  );
  return new Map(refs.map((ref) => [itemId(ref.id), ref.id]));
}

/** Resolve the reading list and verify both content and the Item State in its categories. */
async function snapshot(
  request: RequestReader,
  user: User,
  unread: ReadonlyArray<number>,
  stars: ReadonlyArray<number>,
  initial = false,
) {
  const phase = `${user} User ${initial ? "initial sync" : "after reconnect"}`;
  report(`Checking ${phase}`);
  const discovered = await discover(request, user);
  const items = library.items.filter((item) =>
    discovered.streams.some(({ feed }) => feed.id === item.feedId),
  );
  const unreadItems = unread.map((index) => library.items[index]);
  const starredItems = stars.map((index) => library.items[index]);
  const ids = await streamIds(request, readingList, items);
  // A server ignoring the submitted IDs must not pass by returning the full library.
  const endpoint = "stream/items/contents";
  const synced = [...ids.values()];
  const middle = Math.ceil(synced.length / 2);
  const contents = [];
  for (const batch of [synced.slice(0, middle), synced.slice(middle)]) {
    const form = new URLSearchParams();
    for (const id of batch) {
      form.append("i", id);
    }
    const page = await request.json(endpoint, itemContents, { form });
    expectMembers(
      page.items.map((row) => itemId(row.id)),
      batch.map(itemId),
      `${endpoint} batch starting at offset ${contents.length}`,
    );
    contents.push(...page.items);
  }
  for (const { id, categories, ...result } of contents) {
    const item = items.find((item) => item.id === itemId(id));
    assert.ok(item, `${endpoint}: unexpected Item ID`);
    const origin = discovered.streams.find(
      ({ feed }) => feed.id === item.feedId,
    );
    assert.ok(origin, `subscription/list missing origin for ${item.title}`);
    const step = `${endpoint} ${item.title}`;
    expectFields(
      result,
      {
        title: item.title,
        author: item.author,
        published: item.publishedAt / 1000,
        canonical: [{ href: item.url }],
        summary: { content: item.content },
        origin: {
          streamId: origin.stream,
          title: origin.feed.title,
          htmlUrl: origin.feed.homeUrl,
        },
      },
      step,
    );
    const expectedCategories = [readingList];
    if (!unreadItems.includes(item)) {
      expectedCategories.push(read);
    }
    if (starredItems.includes(item)) {
      expectedCategories.push(starred);
    }
    expectMembers(categories, expectedCategories, `${step} categories`);
  }

  await streamIds(request, readingList, unreadItems, true);
  await streamIds(request, discovered.starredStream, starredItems);
  if (user === "first" && initial) {
    for (const { feed, stream } of discovered.streams) {
      await streamIds(
        request,
        stream,
        items.filter((item) => item.feedId === feed.id),
      );
      report(`${feed.folder}: ${feed.title}`);
    }
    for (const { name, stream } of discovered.folders) {
      const feedIds = new Set(
        library.feeds
          .filter((feed) => feed.folder === name)
          .map((feed) => feed.id),
      );
      const members = items.filter((item) => feedIds.has(item.feedId));
      await streamIds(request, stream, members);
      report(`${name}: ${members.length} Items`);
    }
    report(
      `Discovered ${discovered.streams.length} Subscriptions and the starred tag`,
    );
  }
  report(
    `${phase}: ${items.length} Items, ${unread.length} unread, ${stars.length} starred`,
  );
  return { ids, starredStream: discovered.starredStream };
}

/** Send the state changes as a reader would, using IDs from its own sync. */
async function editTag(
  request: RequestReader,
  ids: ReadonlyMap<string, string>,
  indices: ReadonlyArray<number>,
  tag: string,
) {
  const form = new URLSearchParams({ a: tag });
  for (const index of indices) {
    const id = ids.get(library.items[index].id);
    assert.ok(id, `edit-tag: no synced ID for ${library.items[index].title}`);
    form.append("i", id);
  }
  const result = await request.text("edit-tag", { form });
  assert.ok(result === "OK", `edit-tag ${tag}: expected OK`);
}

/** Run the same sync before and after writes, with a fresh login for each User and phase. */
export async function sync(
  login: (user: User) => Promise<RequestReader>,
): Promise<void> {
  const {
    unread,
    starred: stars,
    secondUnread,
    secondStarred,
  } = library.expected;
  // Insert one state, mark a starred Item read, and star an already-read Item.
  const markRead = [1, 3];
  const newStar = 0;
  {
    const first = await login("first");
    const { ids, starredStream } = await snapshot(
      first,
      "first",
      unread,
      stars,
      true,
    );
    await snapshot(
      await login("second"),
      "second",
      secondUnread,
      secondStarred,
      true,
    );
    await editTag(first, ids, markRead, read);
    await editTag(first, ids, [newStar], starredStream);
    report("First User marked two shared Items read and starred one");
  }
  await snapshot(
    await login("first"),
    "first",
    unread.filter((index) => !markRead.includes(index)),
    [...stars, newStar],
  );
  await snapshot(await login("second"), "second", secondUnread, secondStarred);
}
