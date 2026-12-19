import { bindings, exports, triggers, type CloudflareConfig } from "cf/config";
import * as entrypoint from "./src/index.tsx" with { type: "cf-worker" };

import {
  FULL_TEXT_QUEUE_NAME,
  SUMMARY_QUEUE_NAME,
} from "./src/feed/item-queue-names.ts";

export default {
  worker: {
    name: "my-greader",
    entrypoint,
    compatibilityDate: "2025-08-03",
    compatibilityFlags: [
      "nodejs_compat",
      "enable_ctx_exports",
      "global_fetch_strictly_public",
    ],
    workersDev: false,
    previewUrls: false,
    domains: [
      { hostname: "reader.iamjkahn.com", production: true, previews: false },
    ],
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: { headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 0.05 },
    },
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: [
        "/",
        "/app/api/*",
        "/reader/*",
        "/api/*",
        "/accounts/*",
        "/auth/*",
      ],
    },
    triggers: [
      triggers.queue({
        name: SUMMARY_QUEUE_NAME,
        maxBatchSize: 1,
        maxRetries: 3,
        retryDelay: 60,
      }),
      triggers.queue({
        name: FULL_TEXT_QUEUE_NAME,
        maxBatchSize: 1,
        maxRetries: 3,
        retryDelay: 60,
      }),
      triggers.scheduled({ schedule: "*/30 * * * *" }),
      triggers.scheduled({ schedule: "0 3 * * *" }),
    ],
    env: {
      SUMMARY_QUEUE: bindings.queue<string>({ name: SUMMARY_QUEUE_NAME }),
      FULL_TEXT_QUEUE: bindings.queue<string>({ name: FULL_TEXT_QUEUE_NAME }),
      AI: bindings.ai(),
      AI_GATEWAY_ID: bindings.text("default"),
      AI_SUMMARY_MODELS: bindings.text(
        "@cf/meta/llama-3.3-70b-instruct-fp8-fast,anthropic/claude-haiku-4.5",
      ),
      DB: bindings.d1({
        name: "rss-reader",
        id: "63efba50-bf5f-497c-8f1e-e0c4c341546d",
      }),
      ANALYTICS: bindings.analyticsEngineDataset({
        name: "rss_reader_metrics_v2",
      }),
      LOGIN_RATE_LIMITER: bindings.rateLimit({
        namespace: "1001",
        simple: { limit: 5, period: 60 },
      }),
      ITEM_RETENTION_DAYS: bindings.text("30"),
      CF_ACCOUNT_ID: bindings.text("0fd0283d83ecc1b5c563c57c91893694"),
      DISPLAY_TIMEZONE: bindings.text("America/Chicago"),
      ANALYTICS_ENABLED: bindings.text("true"),
      CF_ACCESS_AUD: bindings.secret(),
      CF_ACCESS_ISSUER: bindings.secret(),
    },
    exports: {
      FeedPollingWorkflow: exports.workflow({ name: "feed-polling" }),
    },
  },
} satisfies CloudflareConfig;
