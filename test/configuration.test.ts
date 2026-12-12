import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  array,
  boolean,
  number,
  object,
  optional,
  parse,
  string,
} from "valibot";
import { FeedPollingWorkflow } from "../src/index";

// Keep assertions limited to configuration that controls dispatch or required capabilities.
const configuration = parse(
  object({
    main: string(),
    triggers: object({ crons: array(string()) }),
    workflows: array(object({ binding: string(), class_name: string() })),
    d1_databases: array(object({ binding: string() })),
    analytics_engine_datasets: array(object({ binding: string() })),
    ratelimits: array(
      object({
        name: string(),
        namespace_id: string(),
        simple: object({ limit: number(), period: number() }),
      }),
    ),
    secrets: object({ required: array(string()) }),
    observability: object({
      enabled: boolean(),
      redact_query_string: optional(boolean()),
      logs: optional(object({ head_sampling_rate: number() })),
      traces: object({
        enabled: boolean(),
        head_sampling_rate: optional(number()),
      }),
    }),
  }),
  JSON.parse(env.TEST_WRANGLER_CONFIG),
);

describe("consequential Worker configuration", () => {
  it("redacts platform request queries and samples logs independently of traces", () => {
    expect(configuration.observability).toMatchObject({
      enabled: true,
      redact_query_string: true,
      logs: { head_sampling_rate: 1 },
      traces: { enabled: true, head_sampling_rate: 0.05 },
    });
  });

  it("configures exactly the schedules exercised by scheduled dispatch tests", () => {
    expect(configuration.triggers.crons.toSorted()).toEqual([
      "*/30 * * * *",
      "0 3 * * 1",
    ]);
  });

  it("registers the Polling binding with an exported Workflow class", () => {
    const registrations = configuration.workflows.filter(
      (workflow) => workflow.binding === "FEED_POLLING_WORKFLOW",
    );

    expect(configuration.main).toBe("./src/index.tsx");
    expect(registrations).toEqual([
      { binding: "FEED_POLLING_WORKFLOW", class_name: "FeedPollingWorkflow" },
    ]);
    expect(FeedPollingWorkflow).toBeTypeOf("function");
    expect(env.FEED_POLLING_WORKFLOW.create).toBeTypeOf("function");
  });

  it("declares required storage, analytics, login, and Access bindings", () => {
    expect(
      configuration.d1_databases.map((database) => database.binding),
    ).toContain("DB");
    expect(
      configuration.analytics_engine_datasets.map((dataset) => dataset.binding),
    ).toContain("ANALYTICS");
    expect(
      configuration.ratelimits.filter(
        (limiter) => limiter.name === "LOGIN_RATE_LIMITER",
      ),
    ).toEqual([
      {
        name: "LOGIN_RATE_LIMITER",
        namespace_id: expect.stringMatching(/^\d+$/),
        simple: { limit: 5, period: 60 },
      },
    ]);
    expect(configuration.secrets.required).toEqual(
      expect.arrayContaining(["CF_ACCESS_AUD", "CF_ACCESS_ISSUER"]),
    );
    expect(env.DB.prepare).toBeTypeOf("function");
    expect(env.ANALYTICS.writeDataPoint).toBeTypeOf("function");
    expect(env.LOGIN_RATE_LIMITER.limit).toBeTypeOf("function");
  });
});
