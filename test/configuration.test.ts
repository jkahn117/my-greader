import { describe, expect, it } from "vitest";
import config from "../cloudflare.config";

const { worker } = config;

describe("production Worker wiring", () => {
  it("disables alternate public URLs and the development Access bypass", () => {
    expect(worker.workersDev).toBe(false);
    expect(worker.previewUrls).toBe(false);
    expect(worker.env).not.toHaveProperty("DEV_MODE");
    expect(worker.env.CF_ACCESS_AUD.type).toBe("secret");
    expect(worker.env.CF_ACCESS_ISSUER.type).toBe("secret");
  });

  it("redacts query strings from platform telemetry", () => {
    expect(worker.observability.redactQueryString).toBe(true);
  });

  it("enables the native login limit, which the handler allows local tests to omit", () => {
    expect(worker.env.LOGIN_RATE_LIMITER).toMatchObject({
      type: "rate-limit",
      simple: { limit: 5, period: 60 },
    });
  });

  it("routes API requests to the Worker before the SPA fallback", () => {
    expect(worker.assets.runWorkerFirst).toEqual(
      expect.arrayContaining([
        "/",
        "/app/api/*",
        "/reader/*",
        "/api/*",
        "/accounts/*",
        "/auth/*",
      ]),
    );
  });

  it("connects each Item producer to its own consumer without renaming Summaries", () => {
    const queues = [
      worker.env.FULL_TEXT_QUEUE.name,
      worker.env.SUMMARY_QUEUE.name,
    ];
    expect(queues).toEqual(["my-greader-full-text", "my-greader-summaries"]);
    expect(
      worker.triggers
        .filter((trigger) => trigger.type === "queue")
        .map((trigger) => trigger.name)
        .sort(),
    ).toEqual(queues);
  });

  it("registers both schedules dispatched by the cron handler", () => {
    expect(
      worker.triggers
        .filter((trigger) => trigger.type === "scheduled")
        .map((trigger) => trigger.schedule)
        .sort(),
    ).toEqual(["*/30 * * * *", "0 3 * * 1"]);
  });
});
