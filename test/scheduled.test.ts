import { env, exports } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { object, parse, string } from "valibot";
import worker from "../src/index";
import { scheduled } from "../src/handlers/cron";
import { getDb } from "../src/lib/db";
import { cycleRuns } from "../src/db/schema";

beforeEach(async () => {
  await env.DB.exec("DELETE FROM cycle_runs");
});
afterEach(() => vi.restoreAllMocks());

describe("scheduled Worker dispatch", () => {
  it("ignores an unknown schedule without starting a Workflow or purging data", async () => {
    const create = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await getDb(env.DB).insert(cycleRuns).values({ id: "expired", ranAt: 0 });
    const cron = "*/30 * * * * ";
    await scheduled({ cron }, env, createExecutionContext(), { create });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
      level: "warn",
      operation: "unknownCron",
      cron,
    });
    expect(create).not.toHaveBeenCalled();
    expect(await getDb(env.DB).select().from(cycleRuns)).toMatchObject([
      { id: "expired" },
    ]);
  });

  it("starts one scheduled Workflow through the Worker entry point", async () => {
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const cron = "*/30 * * * *";
    await worker.scheduled({ cron }, env, createExecutionContext());
    await vi.waitFor(async () => {
      const cycles = await getDb(env.DB).select().from(cycleRuns);
      expect(cycles).toMatchObject([
        { triggerReason: "scheduled", status: "completed", outcome: "empty" },
      ]);
      const events = output.mock.calls
        .flat()
        .map(String)
        .filter((line) => line.includes('"operation":"triggerPolling"'));
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0])).toMatchObject({
        level: "info",
        cron,
        instanceId: cycles[0].id,
        triggerReason: "scheduled",
      });
    });
  });

  it("preserves forced attribution through the authenticated sync route", async () => {
    const context = createExecutionContext();

    const response = await worker.fetch(
      new Request("http://localhost/app/api/feeds/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: true }),
      }),
      env,
      context,
    );

    await waitOnExecutionContext(context);

    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ triggered: true, forced: true });
    const { instanceId } = parse(object({ instanceId: string() }), body);
    const instance = await exports.FeedPollingWorkflow.get(instanceId);
    await vi.waitFor(async () => {
      expect(await instance.status()).toMatchObject({ status: "complete" });
    });
    const cycles = await getDb(env.DB).select().from(cycleRuns);
    expect(cycles).toMatchObject([{ id: instanceId, triggerReason: "forced" }]);
  });

  it("propagates Workflow creation failure without logging a successful start", async () => {
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("Workflow service unavailable");
    const create = vi.fn().mockRejectedValue(failure);

    await expect(
      scheduled({ cron: "*/30 * * * *" }, env, createExecutionContext(), {
        create,
      }),
    ).rejects.toBe(failure);

    expect(create).toHaveBeenCalledExactlyOnceWith({
      params: { triggerReason: "scheduled" },
    });
    expect(output).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errors.mock.calls[0][0]))).toMatchObject({
      level: "error",
      operation: "triggerPolling",
      error: { message: "Workflow service unavailable" },
    });
  });
});
