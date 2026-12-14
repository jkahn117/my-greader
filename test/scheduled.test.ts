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
    await getDb(env.DB).insert(cycleRuns).values({ id: "expired", ranAt: 0 });
    await scheduled({ cron: "*/30 * * * * " }, env, { create });
    expect(create).not.toHaveBeenCalled();
    expect(await getDb(env.DB).select().from(cycleRuns)).toMatchObject([
      { id: "expired" },
    ]);
  });

  it("starts one scheduled Workflow through the Worker entry point", async () => {
    await worker.scheduled({ cron: "*/30 * * * *" }, env);
    await vi.waitFor(async () => {
      expect(await getDb(env.DB).select().from(cycleRuns)).toMatchObject([
        { triggerReason: "scheduled", status: "completed", outcome: "empty" },
      ]);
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
    const output = vi.spyOn(console, "log");
    const failure = new Error("Workflow service unavailable");
    const create = vi.fn().mockRejectedValue(failure);

    await expect(
      scheduled({ cron: "*/30 * * * *" }, env, { create }),
    ).rejects.toBe(failure);

    expect(create).toHaveBeenCalledExactlyOnceWith({
      params: { triggerReason: "scheduled" },
    });
    expect(output.mock.calls.flat().join(" ")).not.toContain(
      "feed polling workflow started",
    );
  });
});
