CREATE TABLE item_directory (
  id TEXT PRIMARY KEY NOT NULL,
  feed_id TEXT NOT NULL REFERENCES feeds(id),
  url TEXT,
  title TEXT,
  published_at INTEGER
);
