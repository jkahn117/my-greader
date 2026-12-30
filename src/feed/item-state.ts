import type { StreamScope } from "./stream";

export interface ItemStateUpdate {
  isRead?: boolean;
  isStarred?: boolean;
}

export interface UpdatedItem {
  itemId: string;
  feedId: string;
}

export interface ItemStateModule {
  update(params: {
    userId: string;
    itemIds: Array<string>;
    changes: ItemStateUpdate;
  }): Promise<Array<UpdatedItem>>;
  setStarredItemRead(
    userId: string,
    itemId: string,
    isRead: boolean,
  ): Promise<boolean>;
  markAllRead(params: {
    userId: string;
    scope: StreamScope;
    before: number | null;
  }): Promise<number>;
}

/** Owns per-User Item State transitions and scoped bulk updates. */
export function createItemStateModule(dbBinding: D1Database): ItemStateModule {
  /** Filters requested Items through the User's Subscriptions before changing state. */
  async function update(params: {
    userId: string;
    itemIds: Array<string>;
    changes: ItemStateUpdate;
  }): Promise<Array<UpdatedItem>> {
    const itemIds = [...new Set(params.itemIds)];

    if (itemIds.length === 0) {
      return [];
    }

    const setClauses: Array<string> = [];

    if (params.changes.isRead !== undefined) {
      setClauses.push(
        "is_read = excluded.is_read",
        "read_at = excluded.read_at",
      );
    }

    if (params.changes.isStarred !== undefined) {
      setClauses.push("is_starred = excluded.is_starred");
    }

    if (setClauses.length === 0) {
      return [];
    }

    const isRead = params.changes.isRead === true ? 1 : 0;
    const isStarred = params.changes.isStarred === true ? 1 : 0;
    const readAt = params.changes.isRead === true ? Date.now() : null;

    const ids = JSON.stringify(itemIds);
    const statements: Array<D1PreparedStatement> = [];
    if (isStarred) {
      // Restore and star in one transaction. Polling may already have brought the Item back.
      statements.push(
        dbBinding
          .prepare(`
          INSERT INTO items (id, feed_id, url, title, published_at, fetched_at)
          SELECT d.id, d.feed_id, d.url, d.title, d.published_at, ?
          FROM item_directory d
          JOIN subscriptions s ON s.feed_id = d.feed_id AND s.user_id = ?
          WHERE d.id IN (SELECT value FROM json_each(?))
          ON CONFLICT(id) DO NOTHING
        `)
          .bind(Date.now(), params.userId, ids),
      );
    }

    // A reused GUID must not redirect a late star to another Feed.
    const sameFeed = isStarred
      ? `AND NOT EXISTS (
           SELECT 1 FROM item_directory d WHERE d.id = i.id AND d.feed_id <> i.feed_id
         )`
      : "";
    statements.push(
      dbBinding
        .prepare(`
        INSERT INTO item_state (item_id, user_id, is_read, is_starred, read_at)
        SELECT i.id, s.user_id, ?, ?, ?
        FROM items i
        JOIN subscriptions s ON s.feed_id = i.feed_id AND s.user_id = ?
        WHERE i.id IN (SELECT value FROM json_each(?)) ${sameFeed}
        ON CONFLICT (item_id, user_id) DO UPDATE SET ${setClauses.join(", ")}
        RETURNING item_id AS itemId,
          (SELECT feed_id FROM items WHERE id = item_state.item_id) AS feedId
      `)
        .bind(isRead, isStarred, readAt, params.userId, ids),
    );

    const results = await dbBinding.batch<UpdatedItem>(statements);
    return results.at(-1)?.results ?? [];
  }

  /** Marks unread Items in a supported Stream scope without loading them into Worker memory. */
  async function markAllRead(params: {
    userId: string;
    scope: StreamScope;
    before: number | null;
  }): Promise<number> {
    if (
      params.scope.type === "starred" ||
      params.scope.type === "unsupported"
    ) {
      return 0;
    }

    const scopeClauses: Array<string> = [];

    const bindings: Array<string | number | null> = [
      params.userId,
      Date.now(),
      params.userId,
      params.userId,
    ];

    if (params.scope.type === "feed") {
      scopeClauses.push(
        "i.feed_id IN (SELECT id FROM feeds WHERE id = ? OR feed_url = ?)",
      );
      bindings.push(params.scope.value, params.scope.value);
    } else if (params.scope.type === "folder") {
      scopeClauses.push("sub.folder = ?");
      bindings.push(params.scope.value);
    }

    if (params.before !== null) {
      scopeClauses.push("i.published_at < ?");
      bindings.push(params.before);
    }

    const scopeSql =
      scopeClauses.length > 0 ? `AND ${scopeClauses.join(" AND ")}` : "";

    const result = await dbBinding
      .prepare(
        `
          INSERT INTO item_state (item_id, user_id, is_read, is_starred, read_at)
          SELECT i.id, ?, 1, COALESCE(state.is_starred, 0), ?
          FROM items i
          INNER JOIN subscriptions sub
            ON sub.feed_id = i.feed_id AND sub.user_id = ?
          LEFT JOIN item_state state
            ON state.item_id = i.id AND state.user_id = ?
          WHERE COALESCE(state.is_read, 0) = 0
            ${scopeSql}
          ON CONFLICT (item_id, user_id) DO UPDATE SET
            is_read = 1,
            read_at = excluded.read_at
        `,
      )
      .bind(...bindings)
      .run();

    return result.meta.changes ?? 0;
  }

  /** A stale Reader page must not change an Item after unstar or unsubscribe. */
  async function setStarredItemRead(
    userId: string,
    itemId: string,
    isRead: boolean,
  ) {
    const result = await dbBinding
      .prepare(`
      UPDATE item_state SET is_read = ?, read_at = ?
      WHERE user_id = ? AND item_id = ? AND is_starred = 1
        AND EXISTS (
          SELECT 1 FROM items i JOIN subscriptions s ON s.feed_id = i.feed_id
          WHERE i.id = item_state.item_id AND s.user_id = item_state.user_id
        )
    `)
      .bind(isRead ? 1 : 0, isRead ? Date.now() : null, userId, itemId)
      .run();
    return result.meta.changes === 1;
  }

  return { update, markAllRead, setStarredItemRead };
}
