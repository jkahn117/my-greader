# my-greader

A personal RSS aggregator backend that runs on Cloudflare Workers. It exposes a Google Reader-compatible API, so RSS readers with FreshRSS sync support can use it without a separate FreshRSS server. The project also includes an Access-protected web dashboard for managing subscriptions, API tokens, and feed activity.

## How it works

The Worker serves two interfaces:

- **RSS readers** use the Google Reader API and authenticate with an API token.
- **You** use the management dashboard, protected by Cloudflare Access.

Cloudflare D1 stores subscriptions, articles, read/star state, tokens, and polling history. A scheduled Cloudflare Workflow fetches feeds and records results. The dashboard reads durable activity from D1 and can show optional aggregate trends from Workers Analytics Engine.

The Worker uses Hono for HTTP APIs. The management dashboard is a React SPA built with Vite, TanStack Router, shadcn components, and Tailwind CSS, served as Workers static assets under `/app`. It calls same-origin JSON endpoints under `/app/api/*`. Feed parsing uses Feedsmith with strict XML validation and a lenient linkedom fallback.

## Article processing bindings

Before a fresh deployment or upgrade, make sure these Queues exist in the Worker account. The Worker consumes both. Keep the existing summary Queue so in-flight messages still reach the summary consumer.

| Queue | Producer binding |
| --- | --- |
| `my-greader-summaries` | `SUMMARY_QUEUE` |
| `my-greader-full-text` | `FULL_TEXT_QUEUE` |

Create only missing Queues, after approving the target account and rollout:

```bash
pnpm exec cf queues create --queue-name my-greader-summaries
pnpm exec cf queues create --queue-name my-greader-full-text
```

Apply the D1 migrations before deploying the Worker. The full-text consumer stores formatted HTML separately from the original Feed body and does not use Workers AI. After deployment, syncing a new star schedules retrieval. Polling also picks up existing eligible stars in batches, so the first cycle can send requests to publishers without any new stars. Try the [local full-text demo](docs/operator/full-text-demo.md) before rollout.

### AI summaries

Summaries default to off. The `AI` binding routes requests through the account's `default` AI Gateway without a separate gateway token. Cloudflare creates that gateway on the first authenticated request if it doesn't already exist. Before enabling summaries, confirm Workers AI access and billing. The Worker disables gateway log collection and caching for its inference requests. The daily Item limit does not cap spend. Set monetary controls in AI Gateway and authorize a live smoke test separately.

Set `AI_SUMMARY_MODELS` in `cloudflare.config.ts` to a comma-separated list of model IDs. Put the default first. Redeploy to change the list. No model migration is needed. Use `@cf/` models that accept `messages` and `max_tokens` and return text in `response` or a chat completion. For `anthropic/claude-` models, use the [Cloudflare catalog ID](https://developers.cloudflare.com/ai/models/anthropic/claude-haiku-4.5/), not the native Anthropic ID.

Llama remains the default. Selecting Claude Haiku 4.5 sends article text and prompts to a third-party provider through AI Gateway. Before selecting it, verify gateway authentication and billing. The [AI binding](https://developers.cloudflare.com/ai-gateway/usage/worker-binding-methods/) uses a stored provider key under the `default` alias if present. Otherwise it uses [Unified Billing credits](https://developers.cloudflare.com/ai-gateway/features/unified-billing/). A key under another alias does not prevent charges to your credits.

If the saved model leaves the list, summaries use the default until you save a new preference or restore the model. If a listed model returns error 5028, the job fails without a retry or a switch to another model. Check **Summaries > Recent activity** for the model and error code.

Enabling a domain also authorizes public HTTPS requests to that exact hostname for excerpts and truncated Items. Review the hostname before enabling it. The Worker uses `global_fetch_strictly_public` for all global fetches, including Feed polling. Requests to your own zone follow its public routes.

Local development uses fixture pages and a fixed response instead of external article requests or Workers AI. Remote bindings are off in Vite and Vitest. Follow the [local summary demo](docs/operator/summary-demo.md) to check delivery and quota without a provider account.

## Fresh deployment

You’ll need a Cloudflare account, a domain managed in Cloudflare DNS, and Node.js with pnpm. The steps below create or update Cloudflare resources. Use [Local development](#local-development) if you only want to run the app locally.

### 1. Configure your Worker and database

Edit [`cloudflare.config.ts`](cloudflare.config.ts):

- Set a unique `worker.name`.
- Set the `DB` binding's name and update its ID after creating the database below.
- Set the production hostname in `worker.domains`, for example `reader.example.com`. The hostname must be in a Cloudflare-managed zone.
- Set `CF_ACCOUNT_ID` and, if desired, `DISPLAY_TIMEZONE`.
- Set the `LOGIN_RATE_LIMITER` namespace to a unique value in your Cloudflare account.

Install dependencies and create the production database:

```bash
pnpm install --frozen-lockfile
pnpm exec cf auth login
pnpm exec cf d1 create --name rss-reader
```

Copy the returned database ID into the `DB` binding. Apply the schema to the remote database. `cf d1 migrations apply` is remote unless you pass `--local`.

```bash
pnpm exec cf d1 migrations apply <DATABASE_ID> --dir drizzle
```

### 2. Add the Worker domain and Cloudflare Access

Access needs to protect the dashboard while leaving API requests available to reader clients. You can configure two Self-hosted applications in Cloudflare Zero Trust for the planned hostname before the Worker is deployed:

1. **API bypass application:** hostname `reader.example.com`, path `/api/greader.php/*`, policy action **Bypass**, include **Everyone**. Bypass is required; an Allow policy redirects API clients to browser login. If your reader uses the supported `/reader/*` or `/accounts/ClientLogin` routes directly, add equivalent bypass applications for those paths.
2. **Dashboard application:** same hostname, no path, policy action **Allow**, include your email address. This protects the dashboard and other management routes.

From the dashboard application settings, copy the **Application Audience (AUD) Tag**. Find your Access team domain in Cloudflare One; the issuer is exactly `https://<team>.cloudflareaccess.com`, with no trailing slash.

### 3. Supply secrets and deploy

Create a temporary JSON file containing the required Access secrets and, optionally, the Analytics Engine read token:

```json
{
  "CF_ACCESS_AUD": "<audience-tag>",
  "CF_ACCESS_ISSUER": "https://<team>.cloudflareaccess.com"
}
```

Keep this file out of version control and remove it after deploying. To enable optional Analytics Engine dashboard queries, add `CF_API_TOKEN` to the JSON with a Cloudflare API token that has **Account Analytics Read** permission. Otherwise, leave it out. Pass the file when deploying:

```bash
pnpm build
pnpm exec cf deploy --prebuilt --secrets-file <path-to-secrets.json>
```

The deploy provisions the custom Worker domain and DNS record. After deployment, open the dashboard hostname and confirm Access login works.

### 4. Connect an RSS reader

In Current, choose **Settings → Sync → FreshRSS**:

```
Server URL:  https://reader.example.com
Username:    your email address
Password:    API Token from Settings → Access
```

Open **Settings → Access** to create or revoke an API Token. Copy the token when it appears. The dashboard shows it only once. Other readers can connect if they support FreshRSS / Google Reader-compatible sync and accept a custom server URL.

### 5. Use the dashboard

Visit `https://reader.example.com/app` and sign in through Cloudflare Access. The dashboard opens on **Reader**. Choose **Overview** and then **View activity** for reading metrics, or open **Settings** for Feeds, Summaries, and Access.

- **Reader** (`/app/reader`): Star an article in Current and sync to see it here. Reader shows the Feed body while it retrieves the article. Refresh to see the full text when available. If retrieval fails, the Feed body stays available. Choose **Open original** to visit the publisher. **Mark as read** and **Mark as unread** sync with Current without removing the star. Opening an article or choosing **Next** leaves its read state alone.
- **Overview** (`/app/overview`): Item and marked-read summaries, Feed health, latest Cycle Run lifecycle, and needs-attention links. Optional Analytics Engine data adds a 30-day trend.
- **Feeds** (`/app/feeds`): filter Subscriptions, import OPML, and start normal or forced polling. Open a Feed for its health, deactivate/reactivate controls, and paginated durable attempt history with attributed Items.
- **Activity** (`/app/reading`): marked-read metrics over 7, 14, or 30 display-timezone calendar days. These describe current Item State and server receipt times, not reading sessions or time spent reading.
- **Summaries** (`/app/summaries`): review UTC usage and manage AI summary defaults and domain rules.
- **Access** (`/app/access`): create and revoke reader API Tokens, and copy FreshRSS connection settings.

The former server-rendered `/app/metrics` and `/app/timeline` pages and top-level `/tokens/*`, `/feeds/*`, and `/import` management endpoints are no longer supported. Reader protocol routes are unchanged.

## Updating an existing deployment

Check the [article processing Queues](#article-processing-bindings) before releasing the Worker.

The Powertools 1.0 upgrade switches the `ANALYTICS` binding to `rss_reader_metrics_v2`. Cloudflare creates the dataset on the first write. No Analytics Engine migration or new token is needed. Overview's optional 30-day ingest trend starts over as new data arrives. D1-backed activity and Feed history are unchanged.

### Set up the GitHub release environment

PR checks need no Cloudflare credentials. Configure GitHub once before the first manual release of an existing Worker. For a new installation, finish [Fresh deployment](#fresh-deployment) first. The workflow does not provision missing resources or apply migrations.

1. In the Cloudflare dashboard, confirm the production account ID and the UUID of the D1 database bound to the Worker. Compare them with `CF_ACCOUNT_ID` and `DB.id` in [cloudflare.config.ts](cloudflare.config.ts). Resolve any mismatch before continuing.
2. In **My Profile → API Tokens**, [create two tokens](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/). Limit both to the production account. Cloudflare shows each token only once.
   - For the migration check, select **Start from scratch** and grant **Account → D1 → Read**. The check only reads filenames from `d1_migrations`.
   - For deployment, start with **Edit Cloudflare Workers** and restrict zone access to the zone that serves the Worker hostname. Review the [template permissions](https://developers.cloudflare.com/fundamentals/api/reference/template/). This project does not use KV or R2, so remove those write permissions. Do not grant D1 Write.
3. In the GitHub repository, open **Settings → Environments → New environment**. Enter `production` and select **Configure environment**.
4. Under **Deployment branches and tags**, choose **Selected branches and tags**. Add a **Branch** rule for exactly `main`. Do not add a tag rule. If you want a separate approval before deployment, enable **Required reviewers** where available and select a reviewer who can approve the run.
5. On the same `production` page, add the first three entries under **Environment secrets** and the last under **Environment variables**. Do not use repository-wide secrets.

| Name | GitHub setting | Value |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Secret | Production account ID |
| `CLOUDFLARE_D1_READ_TOKEN` | Secret | D1 read token |
| `CLOUDFLARE_API_TOKEN` | Secret | Worker deployment token |
| `CLOUDFLARE_D1_DATABASE_ID` | Variable | Production D1 UUID, not the database name |

Leave `CF_ACCESS_AUD`, `CF_ACCESS_ISSUER`, and the optional analytics token `CF_API_TOKEN` on the Worker. Do not copy them into GitHub or reuse the analytics token for deployment.

From the repository checkout, verify the names without printing values or starting a release:

```bash
gh secret list --env production --json name
gh variable list --env production --json name
```

Check that each name appears in the correct list. These commands do not verify token permissions. **Run workflow** on `main` is a real release, not a dry run.

### Release from `main`

1. In **Actions → Checks**, select **Run workflow**, choose `main`, then select **Run workflow** again. Pull requests to `next` and `main`, and manual runs on other branches, run the local checks but cannot enter the release job. Put schema changes in new `drizzle/*.sql` files. Do not edit, rename, or delete files already in the target branch.
2. Open the run. If the release job awaits approval, have a reviewer approve it. If the check reports pending D1 migrations, follow the next section. Pending migrations block the release, not the PR. If the check cannot confirm the target or history, fix the cause before trying again. Do not bypass the check or rewrite `d1_migrations` to make it pass.
3. When the history is current, the release job deploys the same artifact that passed all three Playwright shards, without building again. The `quality` check must pass before the release job can start. If the build artifact has expired, start a new run. Confirm Access login and Current sync after deployment. Keep the hostname-wide Access application and scope bypass policies to the reader routes, never `/api/*` or `/app/api/*`.

Use `gh run list --workflow checks.yml --limit 10` to find a run. Read its output with `gh run view <run-id> --log`.

### Back up and apply pending SQL

1. Check out the `main` commit shown in the blocked run on a trusted machine. Install dependencies with `pnpm install --frozen-lockfile`. Review every pending filename in the run log and read its SQL in `drizzle/`. Confirm the migrations can run while the existing Worker is still serving traffic. If not, plan a separate maintenance window before proceeding.
2. Sign in to the correct Cloudflare account as an operator authorized to manage D1. Verify `<DATABASE_ID>` matches the production `DB` binding and capture a [D1 Time Travel bookmark](https://developers.cloudflare.com/d1/reference/time-travel/) before applying SQL. Record the bookmark with the database UUID. Time Travel has limited retention. If you need a longer-lived backup, also make a [SQL export](https://developers.cloudflare.com/d1/best-practices/import-export-data/) and store it securely.

   ```bash
   pnpm exec cf d1 time-travel get-bookmark <DATABASE_ID>
   ```

3. Apply the reviewed SQL from that checkout. This command targets remote D1 and applies all pending files in the directory. Do not run it if the target or pending list differs from what you reviewed.

   ```bash
   pnpm exec cf d1 migrations apply <DATABASE_ID> --dir drizzle
   ```

4. Start a new **Checks** run on `main`. If `main` has added more migrations, the new run will name them and stop again.

## Polling and retention

A scheduled Workflow checks feeds every 30 minutes. It processes eligible feeds in bounded batches, so the feed count is not limited to one cron invocation. Feeds with new articles are checked sooner; quiet feeds back off gradually, while rate limits and feed-provided timing hints are respected. Repeated errors can deactivate a feed, with the reason visible in the dashboard.

Daily cleanup at 03:00 UTC removes unstarred Items fetched more than 30 days ago by default and expires polling history after 30 days. Starred Items are retained. Cleanup is bounded; logs warn when eligible backlog remains. See [architecture](docs/architecture.md#request-and-polling-flow) for batch limits and history handling. Revoked API Tokens are removed after at least seven days. Set `ITEM_RETENTION_DAYS` in `cloudflare.config.ts` to change Item retention. Set `ANALYTICS_ENABLED` to `"false"` to disable Analytics Engine writes and queries; core dashboard data remains available from D1.

## Verify request observability

The deployment configuration requests 100% Worker logs, 5% Worker traces, and request-query redaction. These are separate from domain-level tracing, whose URLs and query strings may still be captured. See [architecture](docs/architecture.md#request-observability) for the privacy boundary.

Follow [the operations runbook](docs/operator/operations.md) for post-deployment privacy checks, ingestion review, and optional Cloudflare monitoring setup. Deploying does not create alarms, notification destinations, dashboards, or Trace Rules. There is no polling-stop watchdog. The runbook distinguishes daily checks from unexecuted, account-dependent setup recipes.

## Local development

```bash
pnpm install --frozen-lockfile
cp .dev.vars.sample .dev.vars
pnpm exec cf d1 migrations apply <DATABASE_ID> --local --dir drizzle
pnpm dev
```

Use the UUID from the `DB` binding in `cloudflare.config.ts`. `--local` uses `.cloudflare/state/` and does not touch Cloudflare. `cf` does not pick up an old `.wrangler/state/` store automatically. Use Node.js 24.11 or newer on the Node 24 LTS line, as CI does. You do not need global `cf` or `vp` installs.

`pnpm dev` supplies `DEV_MODE=true` through a serve-only Vite override to bypass Access JWT verification locally. Production builds do not include this override. Never set `DEV_MODE` in production. Run `pnpm dev:css` in a separate terminal for CSS watch mode.

## Checks and useful commands

```bash
pnpm cf-typegen    # generate types before lint and typecheck on a clean checkout
pnpm lint          # lint source and tests
pnpm test          # run both Worker test modes and release gate fixtures
pnpm test:release  # run D1 release gate fixtures without Cloudflare access
pnpm typecheck     # TypeScript checks
pnpm build         # CSS + React client + Worker production build
pnpm check         # lint, test, typecheck, and build
pnpm format:check  # check formatting without writing files
pnpm test:browser  # build and run Playwright against the local Worker and client
pnpm test:api      # build and run authenticated Reader API tests against HTTP
```

Browser tests apply migrations and seed a fixture D1 UUID in `.cloudflare/e2e/`. They run the production bundle in local Miniflare with development auth and outbound network blocked. The auth override never goes into the build output. Install Chromium with `pnpm exec playwright install chromium` before running them locally. The Reader API tests start the built Worker locally, seed an isolated D1 database, then exercise login and sync over HTTP with synthetic credentials. `pnpm test:api` builds first. In CI, the build job runs `pnpm test:api:prebuilt` and the deployment dry run, then hands the same bundle to three Playwright shards. Each shard runs on its own runner with independent storage. A Worker startup or binding error means the local server did not become ready; a named scenario failure after startup means an HTTP response or sync result differed from the fixture expectation. The Worker test and static check job runs in parallel with the build. Vitest uses separate local D1 stores in its development and production-auth modes.

`pnpm dev` delegates to Vite through `cf`. `pnpm cf-typegen` writes `.cloudflare/types/index.d.ts` from the project config. Vite+ reads lint and format settings from `vite.config.ts`. `pnpm studio` opens Drizzle Studio for the default local D1 store. `pnpm format` formats TypeScript files.

## Documentation by task

### Operate the application

- [Operations](docs/operator/operations.md): daily and post-deployment checks, followed by optional Cloudflare alarm and dashboard setup.
- [Troubleshooting](docs/operator/troubleshooting.md): investigate a failing or unexpectedly quiet Feed.
- [Local full-text demo](docs/operator/full-text-demo.md): deliver and replay a fixture Item through the full-text Queue.

### Maintain the application

These references describe the implementation and its contracts.

- [Architecture](docs/architecture.md): implemented module boundaries, data flow, persistence, and observability.
- [Authentication](docs/auth-flow.md): Access JWT verification and API Token security contracts.
- [Google Reader API](docs/reference/greader-api.md): reader protocol behavior and client compatibility.
- [Domain vocabulary](CONTEXT.md): names and meanings used in code and specs.
- [Decisions](docs/decisions.md): short, dated choices and their reasons.
See [GitHub Issues](https://github.com/jkahn117/my-greader/issues) for feature specs and open investigations. [AGENTS.md](AGENTS.md) is the entry point for agent-only guidance.
