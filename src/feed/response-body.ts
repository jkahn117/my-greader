// Eight concurrent Feeds can accept up to 24 MiB of input before decoding and parsing.
export const MAX_FEED_RESPONSE_BYTES = 3 * 1024 * 1024;

/** Reads the bytes delivered by fetch, which can differ from the wire Content-Length. */
export async function readFeedResponse(response: Response): Promise<string> {
  const body = response.body;

  if (!body) {
    return "";
  }

  const reader: ReadableStreamDefaultReader<unknown> = body.getReader();
  // Workers' Response.text() preserves a leading UTF-8 BOM.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let bytes = 0;
  let text = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        return text + decoder.decode();
      }

      if (!ArrayBuffer.isView(value)) {
        throw new TypeError("Feed response body did not return bytes");
      }

      bytes += value.byteLength;

      if (bytes > MAX_FEED_RESPONSE_BYTES) {
        throw new Error(
          `Feed response exceeds the ${MAX_FEED_RESPONSE_BYTES}-byte limit`,
        );
      }

      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    // Stop reading now. Slow or failed cancellation must not delay the Feed outcome.
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
