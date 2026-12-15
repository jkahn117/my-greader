import { expect, it, vi } from "vitest";
import { createMetrics, ParseStatus } from "../src/lib/metrics";

it("writes request IDs and Feed dimensions in the v2 Analytics Engine columns", async () => {
  const binding = { writeDataPoint: vi.fn() };
  const first = createMetrics(binding, true, "request-first");
  const second = createMetrics(binding, true, "request-second");

  first.recordFetchError({ feedId: "feed-first", httpStatus: 429 });
  second.recordParse({
    feedId: "feed-second",
    status: ParseStatus.SUCCESS,
    durationMs: 30,
    articleCount: 2,
  });

  expect(binding.writeDataPoint).not.toHaveBeenCalled();
  await second.flush();
  expect(binding.writeDataPoint).toHaveBeenCalledTimes(2);
  await first.flush();

  expect(binding.writeDataPoint.mock.calls).toEqual([
    [
      {
        indexes: ["feed_parse_duration_ms"],
        blobs: [
          "rss-reader",
          "my-greader",
          "feed_parse_duration_ms",
          "Milliseconds",
          "request-second",
          "feed-second",
          "success",
        ],
        doubles: [30],
      },
    ],
    [
      {
        indexes: ["feed_new_articles"],
        blobs: [
          "rss-reader",
          "my-greader",
          "feed_new_articles",
          "Count",
          "request-second",
          "feed-second",
        ],
        doubles: [2],
      },
    ],
    [
      {
        indexes: ["feed_fetch_error"],
        blobs: [
          "rss-reader",
          "my-greader",
          "feed_fetch_error",
          "Count",
          "request-first",
          "feed-first",
          "429",
        ],
        doubles: [1],
      },
    ],
  ]);
});
