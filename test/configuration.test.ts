import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import config from "../cloudflare.config";
import { FeedPollingWorkflow } from "../src/index";

const { worker } = config;

describe("consequential Worker configuration", () => {
  it("redacts platform request queries and samples logs independently of traces", () => {
    expect(worker.observability).toEqual({
      enabled: true,
      redactQueryString: true,
      logs: { headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 0.05 },
    });
  });

  it("routes Reader and dashboard APIs to the Worker before the SPA fallback", () => {
    expect(worker.assets).toEqual({
      notFoundHandling: "single-page-application",
      runWorkerFirst: [
        "/",
        "/app/api/*",
        "/reader/*",
        "/api/*",
        "/accounts/*",
        "/auth/*",
      ],
    });
    expect(worker.workersDev).toBe(false);
    expect(worker.previewUrls).toBe(false);
  });

  it("consumes the producer queue separately from the two polling and cleanup schedules", () => {
    expect(worker.triggers).toEqual([
      {
        type: "queue",
        name: worker.env.SUMMARY_QUEUE.name,
        maxBatchSize: 1,
        maxRetries: 3,
        retryDelay: 60,
      },
      { type: "scheduled", schedule: "*/30 * * * *" },
      { type: "scheduled", schedule: "0 3 * * 1" },
    ]);
  });

  it("registers the named Polling Workflow", () => {
    expect(worker.exports).toEqual({
      FeedPollingWorkflow: { type: "workflow", name: "feed-polling" },
    });
    expect(FeedPollingWorkflow).toBeTypeOf("function");
  });

  it("declares required storage, analytics, login, and Access bindings", () => {
    expect(worker.env.LOGIN_RATE_LIMITER).toEqual({
      type: "rate-limit",
      namespace: "1001",
      simple: { limit: 5, period: 60 },
    });
    expect(worker.env.CF_ACCESS_AUD).toEqual({ type: "secret" });
    expect(worker.env.CF_ACCESS_ISSUER).toEqual({ type: "secret" });
    expect(worker.env).not.toHaveProperty("DEV_MODE");
    expect(env.DB.prepare).toBeTypeOf("function");
    expect(env.ANALYTICS.writeDataPoint).toBeTypeOf("function");
    expect(env.LOGIN_RATE_LIMITER.limit).toBeTypeOf("function");
  });
});
