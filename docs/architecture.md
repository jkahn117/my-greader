# Architecture

This document describes the system as implemented. It is intended for developers and operators; deployment steps are in the [README](../README.md).

## Overview

The application runs as a Cloudflare Worker. Hono routes requests to the Google Reader-compatible API or the Access-protected management interface. Cloudflare D1 is the system of record. A scheduled Cloudflare Workflow polls Feeds; Workers Analytics Engine provides optional aggregate trends.

The main runtime components are:

- **GReader API:** accepts reader sync requests authenticated by API Tokens.
- **Management UI:** a React SPA built with Vite, TanStack Router, shadcn components, and Tailwind CSS; Cloudflare Access protects the dashboard hostname, and Hono verifies Access JWTs for its same-origin JSON APIs.
- **Feed polling:** a scheduled Workflow coordinates fetching, parsing, Item ingestion, health updates, and durable polling history.
- **D1:** stores Users, shared Feeds and Items, per-User Subscriptions and Item State, API Tokens, and operational history.
- **Analytics Engine:** stores optional aggregate metrics. Its failure does not affect durable D1 data.

## Data ownership

- `feeds` holds canonical Feed records shared by subscribers. A Feed is polled once per cycle regardless of how many Users subscribe to it.
- `subscriptions` records each User's relationship to a Feed, including custom title and Folder.
- `items` stores shared Item content. `item_state` stores each User's read and starred state.
- `item_full_text` stores one retrieval job per Item, including the extracted HTML and its UTF-8 byte count on success. Deleting the Item deletes the job. The Feed body stays in `items.content`.
- `summary_settings` defaults to off. During ingestion, the same D1 batch records a pending `item_summaries` row only for Items first inserted by that attempt whose normalized article hostname matches an enabled `summary_rules` row. The Feed hostname plays no part. Deleting an Item cascades to its summary.
- Both GReader content queries check the current switches and return escaped, labeled text and the original link only for a valid completion. All other cases use `items.content`. The [local summary demo](operator/summary-demo.md) uses the same queue consumer with scripted responses.
- `api_tokens` stores hashes and lifecycle metadata, never raw API Tokens.
- `cycle_runs` and `feed_poll_attempts` record polling progress and outcomes for the dashboard and troubleshooting.

The schema is defined in `src/db/schema.ts`; ordered migrations are in `drizzle/`. Migrations preserve existing Item IDs, Subscriptions, Item State, and API Token data. Legacy Feed history that cannot be determined precisely remains unknown rather than being inferred from timestamps.

## Summary processing

The dashboard counts UTC reservations by `reserved_at` and terminal outcomes by `completed_at`. A failed retrieval has no reservation. A retry can finish today against yesterday’s reservation. The 20 most recent jobs show completion time, falling back to reservation or creation time. Counts and activity reflect retained Items, not a billing ledger.

The Summaries dashboard reads settings and rules from `/app/api/summaries`. Writes require a same-origin JSON POST and a valid Access session. D1 checks the combined prompt size at write time. Editing a hostname changes the rule, not the hostname on existing summaries. Feed detail matches current rules against the 50 most recently ingested Items, regardless of when the rules were created.

After recording a Cycle Run, even one with no due Feeds, the Workflow sends up to ten batches of 100 pending or expired Item IDs to `SUMMARY_QUEUE`. A send failure leaves the rows for a later cycle. The consumer never updates Feed health. It claims each row for five minutes with a random ID. Only that ID can reserve capacity or write the result before expiry. Duplicate deliveries for active, finished or deleted Items do nothing.

The parser distinguishes RSS `content:encoded` and inline Atom `content` from descriptions and summaries. The original Item body comes from the longest field. When Reader extraction changes the markup or chooses a different field, D1 keeps the intact full field in `alternate_feed_body` until the job finishes, subject to the same 50 KiB limit. This lets inference discard hidden text before Readability strips visibility attributes without changing the Reader original. Missing bodies, trailing teaser markers, oversized full fields and fallback-parsed Items require retrieval. The fallback parser may repair truncated markup or flatten hidden elements into text.

The consumer accepts only HTTPS on the rule's exact DNS hostname and default port. It checks each of up to three redirects, sends no cookies or authorization headers, and uses the public Workers fetch path. One ten-second deadline covers the entire chain. The same bounded reader used for Feeds caps article responses at 512 KiB. Only complete HTTP 200 HTML or plain text is eligible. Downloaded bodies stay in memory and are never logged or stored. Partial responses, detected access gates and unusable pages leave Reader content unchanged. A publisher can still disguise an excerpt as a complete page.

For both sources, Linkedom removes hidden and non-article elements before Readability extracts the article. The extractor checks visible text for access gates and teasers on downloaded pages. It can return plain text or formatted HTML. The summary processor requests plain text and applies the input limits before reserving capacity. The model receives up to 4000 UTF-8 bytes of trusted instructions and 24,000 bytes of untrusted article text in separate messages, without tools. Visible instructions in an article can still affect accuracy. The Worker asks for at most 1024 output tokens and rejects blank or malformed responses and text over 8192 UTF-16 code units.

The dashboard and queue consumer use the ordered `AI_SUMMARY_MODELS` binding. D1 stores the preferred model in `summary_settings`. If the preference is absent from the list, the first configured model takes its place without changing the preference. An empty or malformed list blocks inference before reservation. The reservation checks that the preference has not changed and records the actual model in `item_summaries`. Workers AI error 5028 ends the job immediately.

The summary adapter pairs each request format with its response parser. Workers AI gets system and user messages. Claude gets a separate `system` field and one user message through AI Gateway. The adapter accepts Workers AI text responses, completed chat answers, and completed Anthropic text blocks. It maps usage to the same token counts even when rejecting partial output or tool calls.

The consumer checks capacity before retrieval. A guarded D1 batch reserves capacity immediately before inference and marks pending or expired unreserved work skipped when the last slot fills, including Items not yet sent to the Queue. Dispatch also skips excess before selecting the next batch. The default limit is 25 distinct Items per UTC day. Failed calls count. Retries reuse the original reservation, even across midnight. Disabled and excess work is skipped, not deferred. The consumer allows three attempts. A crash after inference but before saving can cause another model call. Gateway request logging and caching are disabled for these calls.

## Full-text processing

After `edit-tag` saves a star, the Worker schedules full-text retrieval in the background. A failed queue send does not undo the star or change the Google Reader response. Polling recovers missed work and backfills existing eligible stars independently of summary dispatch. Each successful full-text batch records its dispatch time. Recovery prioritizes unsent jobs and waits an hour before resending an unclaimed delivery. A claim clears that timestamp so an expired claim can be recovered on the next cycle. Both queues carry Item IDs. The Worker uses the queue name to route `my-greader-full-text` to the full-text consumer.

The consumer checks that at least one User has both a star on the Item and a Subscription to its Feed. It checks in the same D1 transaction as the claim and again when saving the outcome. Losing the last eligible star skips the job, even if retrieval succeeded. Only the current five-minute claim can write. A later delivery can reclaim expired work, up to three attempts. A completed, skipped, failed or deleted job needs no fetch on replay.

Retrieval uses the same limits and access checks as summaries, pinned to the Item URL's public HTTPS hostname. In development the consumer uses fixture pages only. Readability resolves relative links against the final URL. The consumer rejects extracted text no longer than the Feed text after whitespace normalization, and rejects serialized HTML over 512 KiB. The stored HTML is untrusted and needs sanitizing before display. Full-text retrieval does not consult summary settings, reserve quota or call a model.

## Request and polling flow

The Worker exposes two authentication paths:

- `/reader/*` and `/accounts/ClientLogin`, also mounted under `/api/greader.php`, implement the reader protocol and validate API Tokens.
- `/app/api/*` exposes management JSON APIs protected by Worker-side Cloudflare Access JWT verification. The old top-level management endpoints have been removed.
- `/app` and client routes under `/app/*` are served through Workers static assets with a single-page-application fallback. The hostname-wide Access application protects the HTML shell and assets at the edge; static asset requests do not run Hono's JWT middleware.

`worker.assets.runWorkerFirst` in `cloudflare.config.ts` sends `/`, `/app/api/*`, reader routes, and logout to Hono rather than the SPA fallback. `/` redirects to `/app`; the client resolves `/app` to Reader. API bypass policies belong only on reader protocol paths, not the dashboard JSON APIs.

The polling cron starts the `feed-polling` Workflow every 30 minutes. The cron and management handlers use the typed `FeedPollingWorkflow` loopback export from `cloudflare:workers`. The Workflow processes eligible Feeds in sequential batches of eight, with concurrent polling within each step to stay within subrequest limits. Selection is global over active subscribed Feeds; normal manual polling uses the same due-time policy. Forced polling bypasses only due time, not Deactivation or the requirement for a Subscription. Poll intervals adapt to Feed activity: quiet Feeds back off, new Items bring checks sooner, and server timing hints such as `<ttl>` and `Retry-After` are respected. Repeated errors can deactivate a Feed. Feed status and diagnostics are available in the dashboard; see [Troubleshooting](operator/troubleshooting.md).

[Polling caps each successful Feed response at 3 MiB](../src/feed/response-body.ts) of bytes delivered by `Response.body`. The reader counts bytes before UTF-8 decoding, ignores `Content-Length`, and cancels on the first chunk over budget. This happens before XML parsing, lenient recovery, or Readability. Overflow records a transient `network` failure with the HTTP status and `parserStatus: not_attempted`. Conditional requests and the 15-second fetch deadline are unchanged.

The 3 MiB cap leaves room for the existing 2.6 MB Feed fixture while limiting eight concurrent Feeds to 24 MiB of accepted input bytes per step. This is not a bound on isolate memory: fetch can deliver an over-limit chunk, and decoded text, parsed documents, and stored Items use separate memory. The 50 KiB limit on stored content for each Item applies after extraction and does not bound the response.

Cloudflare's [Fetch documentation](https://developers.cloudflare.com/workers/runtime-apis/fetch/#how-the-accept-encoding-header-is-handled) describes automatic HTTP decompression when the Worker reads a compressed response. For those responses, the cap applies to the decompressed bytes handed to application code, not compressed wire bytes. Local stream tests do not verify managed-runtime decompression, buffering, or how quickly cancellation stops upstream I/O.

`src/lib/feed-parser.ts` validates XML and normalizes Feedsmith's RSS, Atom, and RDF models for polling; malformed XML can use the existing lenient linkedom fallback. Strict Atom and RDF parsing retains URL-derived Item IDs rather than treating Atom `id` or RDF `about` as GUIDs. RSS publication dates prefer `pubDate` over the first `dc:date`; an invalid selected date falls back to ingestion time. The fallback retains its prior format-specific identity behavior so previously ingested Items and Item State remain linked.

Before preparing ingestion writes, polling limits each publisher metadata field to 16 KiB of UTF-8: Feed title, resolved home page URL, ETag and Last-Modified, and eligible Item title, resolved URL, GUID and author. It keeps the 50 KiB Item content cap and limits each serialized Item row to 128 KiB, including JSON escaping and the brackets around a one-row array. The 1,500,000-byte chunk budget also counts brackets and commas. These are application limits, below [D1's documented 2,000,000-byte maximum for a string, BLOB, or table row](https://developers.cloudflare.com/d1/platform/limits/).

A storage limit rejects the entire Feed response without writing Items, marking the initial backload complete, or updating HTTP validators. The guarded attempt records `failed` and `errorClass: parse` with a field or row limit diagnostic that contains no publisher text. The parser status still says whether strict parsing or fallback produced the data. The failure counts toward transient Deactivation and does not stop later Feed batches. Accepted chunks, Feed health, and the terminal attempt still commit in one D1 batch. D1 errors propagate for Workflow retry instead of being treated as bad publisher data.

Cycle Runs and Feed attempts are durable in D1 so retries can recover from interrupted work and the dashboard can distinguish no work, skipped Feeds, and failures. The Workflow instance ID identifies a Cycle Run; `${cycleRunId}:${feedId}` identifies a logical attempt reused on step retries. Empty selection completes durably without polling. Non-empty completion is reconciled from terminal attempts, not optional analytics. Concurrent polling uses a per-Feed lease and monotonic fence so an older request cannot overwrite a newer Feed result; manual health transitions cancel owned work.

Items link to their first ingestion attempt through `items.first_ingestion_attempt_id`; history never reconstructs attribution from timestamps. Daily cleanup at 03:00 UTC removes unstarred Items past the configured fetched-time retention period and their Item State. It also expires Cycle Runs older than 30 days and their attempts. Before deleting an Item, retention copies its ID, Feed ID, URL, title and publication date into `item_directory` in the same D1 batch. A failed write rolls back the batch. The directory has no expiry and grows by one row per distinct expired Item ID. It stores no bodies, summaries or User state. Streams, unread counts and Reader query live Items only.

When a User adds a star through `edit-tag`, D1 restores a missing Item and writes the star in one transaction only if the User still subscribes to the original Feed. The directory preserves the ID even when it came from a GUID. Restoration never overwrites a live Item. If a different Feed reuses a directory ID, retention skips the conflicting Item and `edit-tag` ignores the ambiguous star. Restoration starts a new fetched-time window. Reader can show the link immediately, but the Feed body is gone. Full-text retrieval follows the usual star process. IDs deleted before the directory existed cannot be recovered without another copy of the mapping.

Each invocation can delete up to 10,000 eligible Items and 400 expired Cycle Runs. Scheduled polling adds 48 Cycle Runs per day, leaving capacity for manual runs and backlog. Item deletion uses at most ten SQL batches of 1,000 Items; history deletion uses at most four batches of 100 Cycle Runs, detaching retained Item attribution and Feed ownership before attempts are deleted. The retention manager runs at most 48 SQL statements in 14 D1 batches and two one-row backlog probes; each batch remains subject to D1's 30-second query/batch limit and Worker runtime limits. See [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/). Structured daily cron logs report deleted counts and `itemsBacklogRemaining` / `cycleRunsBacklogRemaining` booleans (with a warning if either is true); these indicate eligible rows remain, not their count. Backlogs over the caps or sustained growth above daily capacity remain until later daily invocations; the target is capacity, not a guarantee of timely deletion under overload or runtime failure. Revoked API Tokens have a separate seven-day retention policy.

## Module boundaries

| Area | Owns |
| --- | --- |
| `src/index.tsx` and `src/handlers/` | Hono routing, request validation, protocol and JSON responses |
| `src/client/` | React pages, TanStack Router loaders, same-origin API calls, browser interaction |
| `src/shared/dashboard-api.ts` | Dashboard request/response types shared by Worker and client |
| `src/feed/subscriptions.ts` | Feed upsert and Subscription operations |
| `src/feed/item-state.ts` and `src/feed/stream.ts` | User-scoped reading state and API Stream queries |
| `src/feed/poll.ts` | Feed selection, ingestion, Backoff, error handling, and polling state |
| `src/feed/item-jobs.ts` | Bounded Item ID batches, queue delivery, claim IDs, expiry, and attempt limits |
| `src/feed/article.ts` and `src/feed/article-extraction.ts` | Article URLs, bounded retrieval, access checks, and Readability extraction |
| `src/feed/summary-jobs.ts` | Summary eligibility, guarded D1 writes, reservations, and inference |
| `src/feed/full-text-scheduling.ts` | Immediate star dispatch, bounded backfill and recovery after polling |
| `src/feed/full-text-jobs.ts` | Star and Subscription eligibility, guarded retrieval and storage of formatted HTML |
| `src/feed/activity.ts` | D1-backed Overview projections |
| `src/feed/history.ts` | Durable attempt pagination, terminal-check streaks, problem groups, attributed Items |
| `src/feed/reading.ts` | Display-timezone day boundaries and current-Subscription marked-read projections |
| `src/feed/analytics.ts` | Optional Analytics Engine queries and mapping |
| `src/feed/retention.ts` | Bounded Item and operational-history cleanup |
| `src/domain/tokens/` | API Token generation, hashing, lookup, revocation, and retention |

Handlers and the Workflow connect domain modules to Cloudflare bindings and observability. Domain persistence uses D1 directly; there is one store implementation. Analytics delivery is secondary to durable D1 writes.

`src/lib/metrics.ts` declares metric units and dimensions and creates a recorder for each unit of work. The `ANALYTICS` binding writes to `rss_reader_metrics_v2`. Powertools writes the metric name to `index1`, the value to `double1`, the logger's `requestId` to `blob5`, and the declared dimensions in order starting at `blob6`. The reader queries only the v2 dataset. Without Analytics Engine credentials or data, Overview reports the optional trend as unavailable and still returns its D1-backed panels.

The Analytics Engine reader uses HTTP and the optional `CF_API_TOKEN`. A [native SQL replacement](https://github.com/jkahn117/my-greader/issues/75) remains blocked: unified SQL rejects exact `MAX` on sampled data, and the alternative query semantics, account eligibility, and production results are unverified. See the [investigation](https://github.com/jkahn117/my-greader/issues/74) before revisiting the transport.

### Terminal Feed-attempt telemetry

The poller publishes `feedAttemptCompleted` through its existing best-effort observer after the runtime wins a guarded terminal write and reads the committed evidence. Manual Feed health transitions publish the same domain event when they durably cancel an owned attempt. The Workflow and management handler adapt these events through `src/lib/polling-telemetry.ts` into structured logs with `eventName: "feed_attempt_completed"` and the readable message `feed polling attempt completed`. Logging libraries and severity remain outside the polling domain.

Terminal logs contain `cycleRunId`, `attemptId`, `feedId`, `outcome`, `errorClass`, `httpStatus`, `parserStatus`, and `newItems`. These fields come from the logical attempt context and committed D1 evidence. `newItems` is the committed Item count, including zero for attempts that ingest nothing. Inapplicable `errorClass` and `httpStatus` are explicit JSON nulls, not missing fields. `parserStatus` records `success`, `fallback`, `failure`, or `not_attempted`; unknown legacy evidence remains null rather than inferred. Consumers can filter on the stable event name without matching message text.

Failed attempts use error severity and include the persisted credential-redacted diagnostic in `diagnostic` and `error.message`, bounded to 500 characters. The structured `error` also includes `why` and `fix` when the error class is known. Rate-limited attempts use warning severity; all other outcomes use informational severity. Terminal events omit User identity, Feed URLs, and Feed titles. A title can contain upstream text or fall back to a credential-bearing URL; `feedId` is the lookup boundary for durable Feed details.

Only the runtime that wins the terminal write publishes the completion event. Claiming an expired lease also reports the predecessor attempt it durably marks skipped, using that predecessor's identifiers rather than the claimant's. Replaying a completed attempt or losing a concurrent terminal-write race does not emit it again. Emission occurs before optional Analytics Engine delivery and independently of other Feeds in the batch. Observer failures cannot trigger polling retries or change D1 history. This is best-effort telemetry, not a transactional outbox: a crash or read failure after the commit can lose the event, and retries do not backfill it. Management cancellation emits from the transition that wins the guarded write, not from the returning polling runtime or a repeated health-change request. Each terminal event has its own logger so shared polling events do not inherit the acting User's identity. Delivery failure cannot undo a health transition. Use D1-backed Overview and Feed detail to establish durable outcomes.

## Request observability

`cloudflare.config.ts` enables Workers Logs and Worker traces separately. `observability.redactQueryString` removes request query strings from platform-generated Worker log and trace URLs. Logs retain every sampled invocation (`logs.headSamplingRate: 1`) at this project's small scale, including the request's custom logs; Worker traces sample 5% of invocations (`traces.headSamplingRate: 0.05`) to limit steady-state span volume. Sampling is head-based and does not filter sensitive fields. Hono's Powertools middleware supplies `c.var.log` and emits one wide event per request with its request ID, status, duration, and route template when one matched. When handlers make more than one log call, `requestLogs` lists them in order. Reader Stream handlers log counts rather than query-provided Stream IDs; neither platform redaction nor sampling sanitizes application-created log fields. These settings do not change authentication, protocol responses, or D1 history.

Cloudflare's [domain-level Traces and Trace Rules](https://developers.cloudflare.com/observability/traces/configuration/) have separate configuration from Worker observability. A Trace Rule overrides the domain's default rate for matching incoming requests, not the Worker's `traces.headSamplingRate`. Domain-level traces may capture URLs and query strings; the Worker redaction flag is not a promise about that separate telemetry. See the [operator verification steps](../README.md#verify-request-observability) before enabling domain tracing or exporting telemetry. Outbound polling does not forward trace context to arbitrary Feed servers.

### Operational alerts and dashboards

The [operations runbook](operator/operations.md) owns manual Cloudflare monitor, Custom Dashboard, and investigation Trace Rule recipes. Monitors query retained logs through the unified SQL API, separately from the application's Analytics Engine reader. The maintainer must verify account availability and map the emitted JSON fields to the account's actual query schema before setup. Workflow outer-failure logs identify infrastructure errors for investigation; they are not a separate guaranteed durable Cycle Run error event. Hono wide events expose handled HTTP status and duration, while a `pollFeed` event's `durationMs` measures event assembly, not the Feed fetch. Platform invocation failures and timing use invocation telemetry, not counts of all console logs. Reliable missing-Cycle-Run alerting is not established. These operational aids and account-owned dashboards do not replace D1-backed Overview or Feed detail, and no account resources are provisioned by the repository.

## Management client and reading semantics

The React entry is `src/client/main.tsx`, loaded by `index.html`. TanStack Router uses basepath `/app`. The dashboard shell links to Reader and Overview and groups Feeds, Summaries, and Access under Settings. Overview links to Activity at `/app/reading`. Feed details stay under `/app/feeds/:feedId`. The [dashboard design system](design-system.md) describes the shared shell and headings.

Loaders and controls call `/app/api/*` through `src/client/lib/api.ts`; shared types are compile-time contracts, not runtime response validation. The old htmx pages, Metrics tab, and Timeline tab are removed. Overview shows the latest global Cycle Run lifecycle; Feed detail exposes per-Feed attempt evidence rather than a browsable Cycle Run timeline.

Reader loads the signed-in User's starred Stream through `/app/api/reader`, newest publication first. The list omits article bodies. Reader fetches the selected Item through `/app/api/reader/items/:itemId` and checks both the User's star and current Subscription. It prefers completed full text and otherwise shows the Feed body. Google Reader clients still receive the original Stream response, including any applicable AI summary. The client sanitizes that HTML with DOMPurify and allows only HTTP and HTTPS links. An explicit same-origin JSON POST to `/app/api/reader/read` changes `is_read` and `read_at` only while the User still stars the Item and subscribes to its Feed.

The `/app/api/reading` endpoint accepts `days=7|14|30`. It counts current `item_state` rows with `is_read = 1` and a `read_at` receipt in the selected display-timezone calendar-day window. `edit-tag` stamps every explicit mark-read (a repeated mark replaces its receipt) and clears the receipt on unread. `mark-all-as-read` stamps only previously unread Items; it does not re-date already-read Items. Counts are scoped to current Subscriptions, including deactivated Feeds and excluding unsubscribed Feeds. Starred count is current state, not windowed. Today is partial; missing days are zero-filled. Invalid `DISPLAY_TIMEZONE` falls back to UTC on both Activity and Overview. Overview's reading chart uses the same calendar-day boundaries; its summary KPIs retain a rolling seven-day window. Retention can remove older unstarred Items and their receipts. These are marked-read facts, not a read-event log or measures of time spent reading. Overview's rolling-seven-day summaries are distinct from Activity's calendar-day window.

`cf build` delegates to Vite+ and the Cloudflare Vite plugin. The plugin packages the SPA and Worker together under `.cloudflare/output/v1/workers/default/`. Playwright runs that bundle in local Miniflare with its own D1 store and test-only bindings. The Reader API integration suite starts the production bundle locally and exercises it over HTTP with synthetic credentials and isolated D1 storage; it does not share browser or Vitest state. The standalone `pnpm test:api` command builds first. In CI, the build job runs `pnpm test:api:prebuilt` and the deployment dry run, then uploads the production bundle. Three Playwright shards download the same artifact by ID, each on a separate runner with its own D1 store. Static checks and Vitest run alongside the build. Vitest runs the Worker and D1 in separate development and production-auth modes.

The `quality` job requires the Worker checks, build job, and all browser shards to pass. On a manual run from `main`, the production job waits for `quality` and downloads the same artifact by ID. The job checks the built `DB` binding against the production account and database UUID, then compares the filenames in `drizzle/` with `d1_migrations` on that database. It deploys the prebuilt output only if the filenames match. The job never applies SQL. See [release and migration procedures](../README.md#updating-an-existing-deployment).

For authentication details, see [Auth flow](auth-flow.md). For supported protocol behavior, see the [Google Reader API reference](reference/greader-api.md). Recorded choices and their reasons are in [Decisions](decisions.md).
