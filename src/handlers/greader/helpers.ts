import {
  integer,
  maxValue,
  minValue,
  number,
  object,
  optional,
  pipe,
  string,
  transform,
} from "valibot";
import type { StreamScope } from "../../feed/stream";

export type { Variables } from "../../types/context";

/** Maps GReader Stream IDs to the shared domain scope representation. */
export function parseStreamId(streamId: string): StreamScope {
  if (streamId.startsWith("feed/")) {
    return { type: "feed", value: streamId.slice(5) };
  }

  if (streamId.startsWith("user/-/label/")) {
    return {
      type: "folder",
      value: streamId.slice("user/-/label/".length),
    };
  }

  if (streamId === "user/-/state/com.google/starred") {
    return { type: "starred", value: null };
  }

  if (streamId === "user/-/state/com.google/reading-list") {
    return { type: "all", value: null };
  }

  return { type: "unsupported", value: streamId };
}

// ---------------------------------------------------------------------------
// Stream query schemas
// ---------------------------------------------------------------------------

// stream/contents returns full article bodies — keep page size small
export const streamContentsSchema = object({
  s: optional(string(), "user/-/state/com.google/reading-list"),
  n: optional(
    pipe(
      string(),
      transform(Number),
      number(),
      integer(),
      minValue(1),
      maxValue(1000),
    ),
    "20",
  ),
  xt: optional(string()),
  c: optional(string()),
  ot: optional(pipe(string(), transform(Number), number())),
});

// stream/items/ids returns IDs only — clients like Current request up to 10000
export const streamIdsSchema = object({
  s: optional(string(), "user/-/state/com.google/reading-list"),
  n: optional(
    pipe(
      string(),
      transform(Number),
      number(),
      integer(),
      minValue(1),
      maxValue(10_000),
    ),
    "20",
  ),
  xt: optional(string()),
  c: optional(string()),
  ot: optional(pipe(string(), transform(Number), number())),
});
