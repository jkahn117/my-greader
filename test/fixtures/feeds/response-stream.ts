import { vi } from "vitest";

/** Supplies dummy XML whitespace in small chunks without allocating a full body up front. */
export function feedPadding(bytes: number): Array<Uint8Array> {
  const chunk = new Uint8Array(64 * 1024).fill(32);
  const chunks = Array.from(
    { length: Math.floor(bytes / chunk.length) },
    () => chunk,
  );
  const remainder = bytes % chunk.length;

  return remainder ? [...chunks, chunk.subarray(0, remainder)] : chunks;
}

/** Records the bytes the consumer actually pulls, with no speculative prefetch. */
export function streamedFeedResponse(
  chunks: ReadonlyArray<Uint8Array>,
  headers?: HeadersInit,
) {
  const delivered: Array<number> = [];
  const cancel = vi.fn<() => void | Promise<void>>();
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks.at(delivered.length);

        if (chunk) {
          delivered.push(chunk.byteLength);
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
      cancel,
    },
    { highWaterMark: 0 },
  );

  return { response: new Response(stream, { headers }), delivered, cancel };
}
