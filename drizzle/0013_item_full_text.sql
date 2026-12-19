CREATE TABLE item_full_text (
  item_id TEXT PRIMARY KEY NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'skipped', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claim_id TEXT,
  claim_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  completed_at INTEGER,
  diagnostic TEXT CHECK (length(diagnostic) <= 500),
  content TEXT,
  content_bytes INTEGER,
  CHECK (
    (status = 'completed' AND content IS NOT NULL AND content_bytes IS NOT NULL
      AND content_bytes BETWEEN 1 AND 524288 AND content_bytes = length(CAST(content AS BLOB)))
    OR (status <> 'completed' AND content IS NULL AND content_bytes IS NULL)
  )
);
--> statement-breakpoint
CREATE INDEX item_full_text_work ON item_full_text(status, claim_expires_at, created_at);
