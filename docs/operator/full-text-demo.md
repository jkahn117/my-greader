# Try full-text retrieval locally

From a checkout with dependencies installed, run:

```sh
pnpm demo:full-text
```

The command builds the Worker, applies the D1 migrations in a fresh in-memory Miniflare database, and seeds an excerpt, its subscribed User's star, and a pending full-text job. It sends the Item ID to the local `my-greader-full-text` Queue and waits for the Worker to acknowledge it. No Cloudflare login, AI binding, or publisher access is needed. The Worker serves a fixture page for the article URL, and the simulator blocks outbound requests. Your normal local D1 store is untouched.

Expect two `QUEUE my-greader-full-text 1/1` lines. Between them, the command prints the unchanged Feed excerpt and the stored article HTML, including a heading, emphasized text, and a link. After the second delivery, it checks that the row, attempt count, and completion timestamp are unchanged and that the article was fetched only once. Miniflare discards the database when the command exits.

## Compare full text and the Feed excerpt in Reader

Run `pnpm demo:full-text --reader` and open the printed localhost URL. Select **Notes from a morning walk** to see the retrieved article with its heading, emphasis and link. Select **Excerpt only** to see what Reader shows when retrieval fails. Press Ctrl+C to discard the local data. A separate `pnpm dev` uses a different database.

## Recover stars after a queue outage

Run the scheduling demo:

```sh
pnpm demo:full-text --star
```

This run seeds one existing star with no job. It sends a second star through the Google Reader `edit-tag` route with a local API Token. The Worker handling that request has no queue producer. A second copy of the same Worker shares its D1 store and has the working producer and consumer.

Check the output:

1. `edit-tag` returns `OK`. D1 has both stars, one pending job, and no fetches.
2. The demo starts a polling cycle through `/app/api/feeds/sync`. No Feeds are due. The Workflow sends both Item IDs to the Queue. Expect two acknowledgements and one fetch per Item.
3. The demo repeats the star request with the producer available. Expect `Repeated sync: no extra fetch.`

This mode prints outcomes only. Both Items use the same fixture page and distinct Item IDs.

## Diagnose delivery

For a migration or build error, check that the checkout has the full-text migration and consumer, then rerun the command. If the queue does not acknowledge both messages, check the log and confirm the `FULL_TEXT_QUEUE` binding and consumer use the same queue name.

For an approved rollout, follow the [deployment instructions](../../README.md#article-processing-bindings). Do not seed or replay the demo in production. Polling can start requests to publishers for existing stars as soon as you deploy.

Inspect `status`, `attempts`, `claim_expires_at`, and `diagnostic` in `item_full_text` by Item ID. Keep article bodies and private URLs out of logs.

- For missing or pending jobs, check that the Item has an HTTPS link. Confirm that the same User still stars the Item and subscribes to its Feed. Each polling cycle can create or resume up to 1,000 jobs and send up to 1,000 eligible Item IDs. A larger backlog can take several cycles. Check `dispatched_at` before investigating a pending job. Recovery sends new work first and waits an hour before resending a message the Queue accepted but no consumer claimed.
- For a stalled `processing` job, wait for the five-minute claim to expire and the next polling cycle to run. Each Item gets at most three attempts.
- If the last eligible star disappears, the job can become `skipped`. A renewed eligible star can resume it with the remaining attempts. Repeated stars do not reopen `completed` or `failed` jobs.
