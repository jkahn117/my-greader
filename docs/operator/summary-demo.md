# Try AI summaries locally

Run this in a disposable checkout with dependencies installed and no existing `.cloudflare/state`. The demos create local data, including a test API Token for the Reader demo. Never load the fixtures into a shared database. All local demo requests stay on loopback.

To test ingestion and both Reader endpoints together in an isolated Worker, run:

```sh
pnpm test:development test/realistic-feed-polling.test.ts -t 'switches both'
```

## Poll two full articles with a one-Item limit

Use a fresh local store for this demo. Start a loopback-only fixture server in one terminal:

```bash
python3 -m http.server 5189 --bind 127.0.0.1 --directory test/fixtures/feeds
```

In a second terminal, prepare local D1 and start the Worker. Use the sample development variables, not production secrets.

```bash
cp -n .dev.vars.sample .dev.vars
pnpm exec cf d1 migrations apply 63efba50-bf5f-497c-8f1e-e0c4c341546d --local --dir drizzle
db=$(find .cloudflare/state/v3/d1 -name '*.sqlite' ! -name metadata.sqlite)
sqlite3 -bail "$db" <<'SQL'
UPDATE summary_settings SET enabled=1, daily_limit=1;
INSERT INTO summary_rules (hostname, enabled, created_at, updated_at) VALUES ('blog.example.test',1,0,0);
INSERT INTO users (id,email,created_at) VALUES ('demo','demo@example.test',0);
INSERT INTO feeds (id,feed_url,title) VALUES ('demo','http://127.0.0.1:5189/summary-full.xml','Demo');
INSERT INTO subscriptions (id,user_id,feed_id) VALUES ('demo','demo','demo');
SQL
pnpm dev
```

Trigger polling in a third terminal. Once the queue drains, run the query. Adjust the port if Vite picked another one.

```bash
curl -fsS -X POST http://localhost:5173/app/api/feeds/sync -d '{"force":true}'
db=$(find .cloudflare/state/v3/d1 -name '*.sqlite' ! -name metadata.sqlite)
sqlite3 "$db" 'SELECT status,summary,attempts,reserved_at,diagnostic FROM item_summaries;'
```

Expect one `completed` row with `Local fixture summary` and one `skipped` row without a reservation. Both Items retain their Feed bodies. Repeat the poll to verify it creates no extra rows. To replay a message directly and verify the reservation count under concurrent delivery, run:

```bash
pnpm test:development test/summary-jobs.test.ts
```

## Edit rules for a multi-domain Feed

Use the full-article demo above with a fresh store. Omit the two SQL statements that set the daily limit and add the rule. Change `summary-full.xml` to `summary-domains.xml` in the Feed URL.

Before triggering polling, open `/app/summaries`, enable summaries, set the daily limit to at least two and save. Add two enabled rules:

- `blog.cloudflare.com`: Explain the customer impact with an example.
- `flaviocopes.com`: Give me a short narrative, not a bullet list.

Trigger polling. Refresh recent activity in Summaries. Expect two reservations and two completions. Check the example responses in local D1:

```bash
sqlite3 "$db" 'SELECT hostname,summary FROM item_summaries ORDER BY hostname;'
```

The full Cloudflare Item explains why a shop can update one price without clearing other cached pages. The Flavio Copes excerpt omits the journal habit. Its fixture page supplies the detail about writing a question for tomorrow. The local responses are scripted, not evidence of model quality.

On `/app/feeds/demo`, follow each hostname to its rule. Disable one and return to Feed detail to check its status. The one-Item demo above and the HTTP 403 demo below exercise skipped and failed outcomes. Verify the separate model inputs, both GReader endpoints and unchanged read and starred state with:

```sh
pnpm test:development test/realistic-feed-polling.test.ts -t 'multi-domain|switches both'
```

## Compare a retrieved article with a restricted page

Start the same loopback fixture server as above. In a fresh checkout, copy the sample development variables, migrate local D1 and seed the excerpt Feed instead:

```bash
cp -n .dev.vars.sample .dev.vars
pnpm exec cf d1 migrations apply 63efba50-bf5f-497c-8f1e-e0c4c341546d --local --dir drizzle
db=$(find .cloudflare/state/v3/d1 -name '*.sqlite' ! -name metadata.sqlite)
sqlite3 -bail "$db" <<'SQL'
UPDATE summary_settings SET enabled=1, daily_limit=2;
INSERT INTO summary_rules (hostname, enabled, created_at, updated_at) VALUES ('example.org',1,0,0);
INSERT INTO users (id,email,created_at) VALUES ('demo','demo@example.test',0);
INSERT INTO feeds (id,feed_url,title) VALUES ('demo','http://127.0.0.1:5189/summary-excerpts.xml','Demo');
INSERT INTO subscriptions (id,user_id,feed_id) VALUES ('demo','demo','demo');
INSERT INTO api_tokens (id, user_id, name, token_hash, created_at)
VALUES ('demo', 'demo', 'Local demo', '92c52758741f3d797a66791e29f6500024fb06b6cb369abb216f3212332f9438', 1);
SQL
pnpm dev
```

Trigger polling in another terminal, then fetch both Items after the queue drains:

```bash
curl -fsS -X POST http://localhost:5173/app/api/feeds/sync -d '{"force":true}'
curl -fsS -H 'Authorization: GoogleLogin auth=summary-demo' 'http://localhost:5173/reader/api/0/stream/contents?s=feed/demo'
```

The public Item should show a labeled summary. The restricted Item should still say `A subscriber update.` Development serves `test/fixtures/summary-article.html` for the public URL and returns HTTP 403 for every other article URL. No external page or AI request is made.

The public page says the cache clears in 17 seconds. The excerpt omits that fact. Check that it reaches the model, while hidden text and page metadata do not:

```bash
pnpm test:development test/realistic-feed-polling.test.ts -t 'downloaded article'
```

## Switch both Reader endpoints manually

Use a separate fresh store. For a manual demo, start just after ingestion. Apply the migrations to local D1 and seed one pending Item and one unmatched Item. Use Bash and SQLite 3 from the project root.

```bash
pnpm exec cf d1 migrations apply 63efba50-bf5f-497c-8f1e-e0c4c341546d --local --dir drizzle
db=$(find .cloudflare/state/v3/d1 -name '*.sqlite' ! -name metadata.sqlite)
sqlite3 -bail "$db" < test/fixtures/summary-demo.sql
pnpm dev
```

In another terminal, run the following commands from the same directory. Adjust the port if the dev server printed a different one.

```bash
db=$(find .cloudflare/state/v3/d1 -name '*.sqlite' ! -name metadata.sqlite)
base=http://localhost:5173/reader/api/0/stream
read_both() {
  curl -fsS -H 'Authorization: GoogleLogin auth=summary-demo' "$base/contents?s=feed/demo"
  curl -fsS -H 'Authorization: GoogleLogin auth=summary-demo' "$base/items/contents?i=demo1&i=demo2"
}
read_both
```

Both responses should show `Original article` and `Other article`. Release the stub by writing its fixed response:

```bash
sqlite3 "$db" "UPDATE item_summaries SET status='completed', summary='A < B & C', model='local-stub', completed_at=3000 WHERE item_id='demo1' AND status='pending';"
read_both
```

Only `demo1` should now show `AI summary`, the escaped text `A &lt; B &amp; C`, and a link to the original article. Disable the rule:

```bash
sqlite3 "$db" "UPDATE summary_rules SET enabled=0 WHERE hostname='blog.example.test';"
read_both
```

Both endpoints should return the original content again with the same Item IDs.

## Live gateway smoke test (separate approval required)

Do not run this in CI or against the local demo. Get approval for the environment, public article, gateway, model and potential charges first. Use an isolated, already configured non-production Worker with the Queue and migrations in place. Stop if a deployment or provisioning is required.

1. Confirm the gateway ID, spending controls and disabled prompt logging. Start with summaries off, no pending jobs, no usage today and no other enabled rules.
2. Select the approved model, set the daily limit to one and enable only the approved hostname. Enable summaries and poll a controlled Feed containing one new public full-body Item. Retries can incur additional charges.
3. Refresh Summaries. Check for one reservation, a completion, the intended model and token counts if reported. Confirm the request in gateway metrics. Compare the summary with the article and prompt. Verify both Reader endpoints show the labeled text and original link.
4. Disable summaries immediately, including on failure. Verify that Reader serves the original again. Restore the previous configuration and record the outcome without prompts, article bodies or credentials. Do not retry without approval.
