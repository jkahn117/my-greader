// Eight concurrent Feeds can accept up to 24 MiB of input before decoding and parsing.
export const MAX_FEED_RESPONSE_BYTES = 3 * 1024 * 1024;

/** Polling retains its own budget and diagnostic. */
export async function readFeedResponse(response: Response): Promise<string> {
  const text = await readBoundedResponse(
    response,
    MAX_FEED_RESPONSE_BYTES,
    "Feed",
  );
  if (text === null) {
    throw new Error(
      `Feed response exceeds the ${MAX_FEED_RESPONSE_BYTES}-byte limit`,
    );
  }
  return text;
}

/** Count delivered bytes, not the wire Content-Length. A deadline also cancels a stalled read. */
export async function readBoundedResponse(
  response: Response,
  limit: number,
  source: "Feed" | "Article",
  signal?: AbortSignal,
): Promise<string | null> {
  const body = response.body;

  if (!body) {
    return "";
  }

  const reader: ReadableStreamDefaultReader<unknown> = body.getReader();
  // Workers' Response.text() preserves a leading UTF-8 BOM.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let bytes = 0;
  let text = "";
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });

  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();

      if (done) {
        return text + decoder.decode();
      }

      if (!ArrayBuffer.isView(value)) {
        throw new TypeError(`${source} response body did not return bytes`);
      }

      bytes += value.byteLength;

      if (bytes > limit) {
        cancel();
        return null;
      }

      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    // Slow or failed cancellation must not delay the caller.
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
