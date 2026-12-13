# Try AI summaries locally

Run this in a disposable checkout with dependencies installed and no existing `.cloudflare/state`. The fixture creates a local User and API Token. Never load it into a shared database. No Feed, article, or AI requests are needed.

To test ingestion and both Reader endpoints together in an isolated Worker, run:

```sh
pnpm test:development test/realistic-feed-polling.test.ts -t 'switches both'
```

For a manual demo, start just after ingestion. Apply the migrations to local D1 and seed one pending Item and one unmatched Item. Use Bash and SQLite 3 from the project root.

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
