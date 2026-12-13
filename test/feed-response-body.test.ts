import { describe, expect, it } from "vitest";
import {
  MAX_FEED_RESPONSE_BYTES,
  readFeedResponse,
} from "../src/feed/response-body";
import {
  feedPadding,
  streamedFeedResponse,
} from "./fixtures/feeds/response-stream";

const encoder = new TextEncoder();

describe("Feed response byte budget", () => {
  it("accepts one byte below the budget even with an overstated Content-Length", async () => {
    const limit = MAX_FEED_RESPONSE_BYTES;
    const fixture = streamedFeedResponse(feedPadding(limit - 1), {
      "Content-Length": String(limit + 10),
    });

    expect(fixture.response.headers.get("Content-Length")).toBe(
      String(limit + 10),
    );
    const text = await readFeedResponse(fixture.response);

    expect(text.length).toBe(limit - 1);
    expect(fixture.delivered.reduce((total, bytes) => total + bytes, 0)).toBe(
      limit - 1,
    );
    expect(fixture.cancel).not.toHaveBeenCalled();
  });

  it("accepts exactly the budget with no Content-Length and decodes split UTF-8", async () => {
    const limit = MAX_FEED_RESPONSE_BYTES;
    const suffix = encoder.encode("🌱");
    const fixture = streamedFeedResponse([
      ...feedPadding(limit - suffix.length),
      suffix.subarray(0, 2),
      suffix.subarray(2),
    ]);

    expect(fixture.response.headers.has("Content-Length")).toBe(false);
    const text = await readFeedResponse(fixture.response);

    expect(text.length).toBe(limit - 2);
    expect(text.endsWith("🌱")).toBe(true);
    expect(fixture.delivered.reduce((total, bytes) => total + bytes, 0)).toBe(
      limit,
    );
    expect(fixture.cancel).not.toHaveBeenCalled();
  });

  it("cancels on the first chunk over the byte budget without pulling the rest", async () => {
    const limit = MAX_FEED_RESPONSE_BYTES;
    const suffix = encoder.encode("€");
    const fixture = streamedFeedResponse(
      [
        ...feedPadding(limit - 2),
        suffix.subarray(0, 2),
        suffix.subarray(2),
        encoder.encode("not read"),
      ],
      { "Content-Length": "1" },
    );

    expect(fixture.response.headers.get("Content-Length")).toBe("1");
    fixture.cancel.mockRejectedValueOnce(
      new Error("dummy cancellation failed"),
    );

    await expect(readFeedResponse(fixture.response)).rejects.toThrow(
      "Feed response exceeds the 3145728-byte limit",
    );

    expect(fixture.delivered.reduce((total, bytes) => total + bytes, 0)).toBe(
      limit + 1,
    );
    expect(fixture.cancel).toHaveBeenCalledOnce();
    expect(fixture.response.body?.locked).toBe(false);
  });

  it.each([
    ["an incomplete UTF-8 sequence at EOF", Uint8Array.of(0x61, 0xe2, 0x82)],
    ["a leading UTF-8 BOM", encoder.encode("\uFEFF<rss/>")],
  ])("decodes %s like Response.text()", async (_label, bytes) => {
    const fixture = streamedFeedResponse([
      bytes.subarray(0, 1),
      bytes.subarray(1),
    ]);

    await expect(readFeedResponse(fixture.response)).resolves.toBe(
      await new Response(bytes).text(),
    );
  });
});
