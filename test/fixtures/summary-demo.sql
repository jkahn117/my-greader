-- Disposable local D1 only. These two Items represent a committed poll.
INSERT INTO users (id, email, created_at) VALUES ('demo', 'demo@example.test', 1);
INSERT INTO api_tokens (id, user_id, name, token_hash, created_at)
VALUES ('demo', 'demo', 'Local demo', '92c52758741f3d797a66791e29f6500024fb06b6cb369abb216f3212332f9438', 1);
INSERT INTO feeds (id, feed_url, title) VALUES ('demo', 'https://feed.example.test/rss', 'Demo');
INSERT INTO subscriptions (id, user_id, feed_id) VALUES ('demo', 'demo', 'demo');
UPDATE summary_settings SET enabled = 1, model = 'local-stub';
INSERT INTO summary_rules (hostname, enabled, created_at, updated_at)
VALUES ('blog.example.test', 1, 1, 1);
INSERT INTO items (id, feed_id, title, url, content, published_at, fetched_at) VALUES
  ('demo1', 'demo', 'Matching', 'https://blog.example.test/post', 'Original article', 2000, 2000),
  ('demo2', 'demo', 'Unmatched', 'https://other.example.test/post', 'Other article', 1000, 1000);
INSERT INTO item_summaries (item_id, hostname, requires_retrieval, created_at)
VALUES ('demo1', 'blog.example.test', 0, 2000);
