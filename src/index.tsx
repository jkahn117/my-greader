import { exports } from "cloudflare:workers";
import { Hono } from "hono";
import { tokenMiddleware } from "./middleware/token";
import { accessMiddleware } from "./middleware/access";
import { observabilityMiddleware } from "./middleware/observability";
import { greader } from "./handlers/greader";
import { dashboardHandler } from "./handlers/dashboard";
import { tokensApiHandler } from "./handlers/tokens_api";
import { consumeFullText } from "./feed/full-text-jobs";
import {
  FULL_TEXT_QUEUE_NAME,
  SUMMARY_QUEUE_NAME,
} from "./feed/item-queue-names";
import { consumeSummaries } from "./feed/summary-jobs";
import { scheduled } from "./handlers/cron";
import { FeedPollingWorkflow } from "./workflows/feed_polling";
import type { Variables } from "./types/context";

// Env is inferred from cloudflare.config.ts by `cf workers types`.
const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Enrich logger with request context (correlation ID, CF properties) and create
// a request-scoped wide event before any route handler runs.
app.use("*", observabilityMiddleware);

// ---------------------------------------------------------------------------
// GReader API — token auth via D1 lookup (see middleware/token.ts)
// ---------------------------------------------------------------------------

// /reader/* requires token auth; /accounts/ClientLogin does not (it IS the auth entry point)
// Both bare paths and the /api/greader.php/* prefix used by FreshRSS clients (e.g. Current) are supported.
app.use("/reader/*", tokenMiddleware);

app.use("/api/greader.php/reader/*", tokenMiddleware);

app.route("/", greader);

app.route("/api/greader.php", greader);

// ---------------------------------------------------------------------------
// Management UI (Cloudflare Access protected)
// ---------------------------------------------------------------------------

// The whole React dashboard (pages and JSON API) requires a valid
// Cloudflare Access JWT.
app.use("/app/*", accessMiddleware);

// Dashboard JSON API for the React management client (under /app/api/*)
app.route("/", dashboardHandler);

app.route("/", tokensApiHandler); // /app/api/tokens

// Logout: redirect to Cloudflare Access logout endpoint on the same domain
app.get("/auth/logout", (c) => {
  const { protocol, host } = new URL(c.req.url);

  return c.redirect(`${protocol}//${host}/cdn-cgi/access/logout`);
});

// /app → React client's default route (client routes resolve via the
// static-asset SPA fallback in cloudflare.config.ts)
app.get("/app", (c) => c.redirect("/app/overview"));

app.get("/", (c) => c.redirect("/app"));

// Workers module export — fetch handler + scheduled cron handler + Workflow class
export default {
  fetch: app.fetch.bind(app),
  // Both queues carry plain Item IDs. Only the queue name selects the processor.
  queue(batch: MessageBatch<unknown>, env: Env) {
    switch (batch.queue) {
      case SUMMARY_QUEUE_NAME:
        return consumeSummaries(batch, env);
      case FULL_TEXT_QUEUE_NAME:
        return consumeFullText(batch, env);
      default:
        throw new Error(`No Item consumer configured for queue ${batch.queue}`);
    }
  },
  scheduled(
    event: Pick<ScheduledController, "cron">,
    env: Parameters<typeof scheduled>[1],
  ) {
    return scheduled(event, env, exports.FeedPollingWorkflow);
  },
};

export { FeedPollingWorkflow };
