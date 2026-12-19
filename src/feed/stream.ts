/**
 * Stream query module — owns GReader and dashboard Reader Item visibility
 * and pagination.
 *
 * `createStreamModule(dbBinding)` returns paginated scope queries and
 * ID lookups. It also exports StreamScope, ItemRow, and toGReaderItem
 * for adapters.
 *
 * GReader handlers become thin adapters: parse HTTP params, call
 * this module, and map results to the JSON wire format.
 */
import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { renderSummary } from "./summaries";
import { getDb } from "../lib/db";
import { encodeContinuation, toGreaderItemId } from "../lib/crypto";
import type { ContinuationCursor } from "../lib/crypto";
import {
  feeds,
  itemFullText,
  items,
  itemState,
  subscriptions,
} from "../db/schema";
import type { items as itemsTable } from "../db/schema";

export type StreamType = "feed" | "folder" | "all" | "starred" | "unsupported";

export interface StreamScope {
  type: StreamType;
  value: string | null;
}

export type ItemRow = {
  item: typeof itemsTable.$inferSelect;
  summary: string | null;
  feedId: string;
  feedTitle: string | null;
  htmlUrl: string | null;
  isRead: number | null;
  isStarred: number | null;
};

export function toGReaderItem(r: ItemRow) {
  const categories = ["user/-/state/com.google/reading-list"];

  if (r.isRead) {
    categories.push("user/-/state/com.google/read");
  }

  if (r.isStarred) {
    categories.push("user/-/state/com.google/starred");
  }

  const publishedSec = r.item.publishedAt
    ? Math.floor(r.item.publishedAt / 1000)
    : 0;

  return {
    id: toGreaderItemId(r.item.id),
    title: r.item.title ?? "",
    canonical: [{ href: r.item.url ?? "" }],
    alternate: [{ href: r.item.url ?? "", type: "text/html" }],
    summary: {
      content: renderSummary(r.summary, r.item.url) ?? r.item.content ?? "",
    },
    author: r.item.author ?? "",
    published: publishedSec,
    updated: publishedSec,
    origin: {
      streamId: `feed/${r.feedId}`,
      title: r.feedTitle ?? "",
      htmlUrl: r.htmlUrl ?? "",
    },
    categories,
  };
}

export interface ScopeParams {
  scope: StreamScope;
  userId: string;
  excludeRead: boolean;
  newerThan: number | null;
  cursor: ContinuationCursor | null;
}

export interface PageResult {
  page: Array<ItemRow>;
  hasMore: boolean;
  continuation?: string;
}

export interface ItemIdRow {
  id: string;
  publishedAt: number | null;
}

export interface IdPageResult {
  page: Array<ItemIdRow>;
  continuation?: string;
}

/** Both metadata projections use the last visible Item, not the lookahead row, as the cursor. */
function itemPage<T extends ItemIdRow>(rows: Array<T>, limit: number) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  if (rows.length > limit && last?.publishedAt && last.id) {
    return {
      page,
      continuation: encodeContinuation(last.publishedAt, last.id),
    };
  }
  return { page };
}

/** Returns D1 Stream queries that all filter to the User's own Subscriptions. */
export function createStreamModule(dbBinding: D1Database) {
  const d = getDb(dbBinding);

  /** Resolves the Feed ID and URL forms accepted by GReader clients. */
  async function resolveFeedRef(ref: string) {
    return d
      .select({ id: feeds.id, feedUrl: feeds.feedUrl })
      .from(feeds)
      .where(or(eq(feeds.id, ref), eq(feeds.feedUrl, ref)))
      .get()
      .then((r) => r ?? null);
  }

  /** Builds private query conditions from a User-scoped Stream request. */
  async function resolveScope(
    params: ScopeParams,
  ): Promise<Array<SQL<unknown>>> {
    const { scope, userId, excludeRead, newerThan, cursor } = params;
    const conditions: Array<SQL<unknown>> = [eq(subscriptions.userId, userId)];

    if (scope.type === "feed") {
      const feed =
        scope.value === null ? null : await resolveFeedRef(scope.value);
      conditions.push(feed ? eq(items.feedId, feed.id) : sql`0 = 1`);
    } else if (scope.type === "folder") {
      conditions.push(
        scope.value === null
          ? sql`0 = 1`
          : eq(subscriptions.folder, scope.value),
      );
    } else if (scope.type === "starred") {
      conditions.push(eq(itemState.isStarred, 1));
    } else if (scope.type === "unsupported") {
      conditions.push(sql`0 = 1`);
    }

    if (excludeRead) {
      conditions.push(sql`COALESCE(${itemState.isRead}, 0) = 0`);
    }

    if (newerThan !== null) {
      conditions.push(gte(items.publishedAt, newerThan * 1000));
    }

    if (cursor !== null) {
      if (cursor.itemId) {
        const beforeCursor = or(
          lt(items.publishedAt, cursor.publishedAt),
          and(
            sql`${items.publishedAt} = ${cursor.publishedAt}`,
            lt(items.id, cursor.itemId),
          ),
        );

        if (beforeCursor) {
          conditions.push(beforeCursor);
        }
      } else {
        conditions.push(lt(items.publishedAt, cursor.publishedAt));
      }
    }

    return conditions;
  }

  /** Both content paths share visibility checks and the live summary policy. */
  function contentQuery(userId: string) {
    return d
      .select({
        item: items,
        summary: sql<string | null>`(
          SELECT s.summary FROM item_summaries s
          JOIN summary_rules r ON r.hostname = s.hostname AND r.enabled = 1
          JOIN summary_settings g ON g.id = 1 AND g.enabled = 1
          WHERE s.item_id = ${items.id} AND s.status = 'completed'
        )`,
        feedId: feeds.id,
        feedTitle: feeds.title,
        htmlUrl: feeds.htmlUrl,
        isRead: itemState.isRead,
        isStarred: itemState.isStarred,
      })
      .from(items)
      .innerJoin(feeds, eq(items.feedId, feeds.id))
      .innerJoin(subscriptions, eq(subscriptions.feedId, feeds.id))
      .leftJoin(
        itemState,
        and(eq(itemState.itemId, items.id), eq(itemState.userId, userId)),
      );
  }

  /** Returns one ordered page while keeping scope predicates inside the module. */
  async function queryPage(
    params: ScopeParams & { limit: number },
  ): Promise<PageResult> {
    const { userId, limit } = params;
    const conditions = await resolveScope(params);

    const rows: Array<ItemRow> = await contentQuery(userId)
      .where(and(...conditions))
      .orderBy(desc(items.publishedAt), desc(items.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const lastItem = page.at(-1);

    const continuation =
      hasMore && lastItem?.item.publishedAt && lastItem.item.id
        ? encodeContinuation(lastItem.item.publishedAt, lastItem.item.id)
        : undefined;

    const result: PageResult = { page, hasMore };

    if (continuation) {
      result.continuation = continuation;
    }

    return result;
  }

  /** Returns an ordered Stream page without loading shared Item content. */
  async function queryIdPage(
    params: ScopeParams & { limit: number },
  ): Promise<IdPageResult> {
    const { userId, limit } = params;

    const conditions = await resolveScope(params);

    const rows = await d
      .select({ id: items.id, publishedAt: items.publishedAt })
      .from(items)
      .innerJoin(feeds, eq(items.feedId, feeds.id))
      .innerJoin(subscriptions, eq(subscriptions.feedId, feeds.id))
      .leftJoin(
        itemState,
        and(eq(itemState.itemId, items.id), eq(itemState.userId, userId)),
      )
      .where(and(...conditions))
      .orderBy(desc(items.publishedAt), desc(items.id))
      .limit(limit + 1);

    return itemPage(rows, limit);
  }

  /** Load starred list metadata without reading any body or summary columns. */
  async function queryStarredPage(
    userId: string,
    cursor: ContinuationCursor | null,
    limit: number,
  ) {
    const conditions = await resolveScope({
      userId,
      scope: { type: "starred", value: null },
      excludeRead: false,
      newerThan: null,
      cursor,
    });
    const rows = await d
      .select({
        id: items.id,
        title: items.title,
        feedTitle: feeds.title,
        publishedAt: items.publishedAt,
        author: items.author,
        url: items.url,
        isRead: itemState.isRead,
      })
      .from(items)
      .innerJoin(feeds, eq(items.feedId, feeds.id))
      .innerJoin(subscriptions, eq(subscriptions.feedId, feeds.id))
      .innerJoin(
        itemState,
        and(eq(itemState.itemId, items.id), eq(itemState.userId, userId)),
      )
      .where(and(...conditions))
      .orderBy(desc(items.publishedAt), desc(items.id))
      .limit(limit + 1);
    return itemPage(rows, limit);
  }

  /** Recheck the star and Subscription together before returning either body. */
  async function queryStarredItem(userId: string, itemId: string) {
    return d
      .select({
        feedContent: items.content,
        fullText: itemFullText.content,
        status: itemFullText.status,
      })
      .from(items)
      .innerJoin(subscriptions, eq(subscriptions.feedId, items.feedId))
      .innerJoin(
        itemState,
        and(eq(itemState.itemId, items.id), eq(itemState.userId, userId)),
      )
      .leftJoin(itemFullText, eq(itemFullText.itemId, items.id))
      .where(
        and(
          eq(items.id, itemId),
          eq(subscriptions.userId, userId),
          eq(itemState.isStarred, 1),
        ),
      )
      .get();
  }

  /** Looks up requested Items in bounded batches while enforcing Subscriptions. */
  async function queryByIds(params: {
    ids: Array<string>;
    userId: string;
  }): Promise<Array<ItemRow>> {
    const { userId } = params;
    const ids = [...new Set(params.ids)];

    if (ids.length === 0) {
      return [];
    }

    const rows: Array<ItemRow> = [];
    // D1 allows 100 bound parameters per query; leave room for fixed predicates.
    const batchSize = 90;

    for (let offset = 0; offset < ids.length; offset += batchSize) {
      const batch = ids.slice(offset, offset + batchSize);

      const batchRows = await contentQuery(userId).where(
        and(eq(subscriptions.userId, userId), inArray(items.id, batch)),
      );

      rows.push(...batchRows);
    }

    return rows;
  }

  return {
    queryPage,
    queryIdPage,
    queryByIds,
    queryStarredPage,
    queryStarredItem,
  };
}
