import { createMessageBatch, createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index";

it("routes the same Item ID to the processor named by each queue", async () => {
  const id = "a".repeat(64);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO feeds (id,feed_url) VALUES ('routing','https://example.org/rss')",
    ),
    env.DB.prepare("INSERT INTO items (id,feed_id) VALUES (?,'routing')").bind(
      id,
    ),
    env.DB.prepare(
      "INSERT INTO item_summaries (item_id,hostname,requires_retrieval,created_at) VALUES (?,'example.org',0,1)",
    ).bind(id),
    env.DB.prepare(
      "INSERT INTO item_full_text (item_id,created_at) VALUES (?,1)",
    ).bind(id),
  ]);
  const messages = [
    { id: "routing", timestamp: new Date(), attempts: 1, body: id },
  ];
  const summary = env.DB.prepare(
    "SELECT status FROM item_summaries WHERE item_id = ?",
  ).bind(id);
  const fullText = env.DB.prepare(
    "SELECT status FROM item_full_text WHERE item_id = ?",
  ).bind(id);

  await worker.queue(
    createMessageBatch("my-greader-summaries", messages),
    env,
    createExecutionContext(),
  );
  expect(await summary.first("status")).toBe("skipped");
  expect(await fullText.first("status")).toBe("pending");

  await worker.queue(
    createMessageBatch("my-greader-full-text", messages),
    env,
    createExecutionContext(),
  );
  expect(await fullText.first("status")).toBe("skipped");
});
