import { expect, it, vi } from "vitest";
import { MAX_ARTICLE_BYTES, retrieveArticle } from "../src/feed/article";

const link = "https://example.org/news/story";
const host = "example.org";

it.each([
  "http://example.org/story",
  "https://example.org:8443/",
  "https://user:pass@example.org/",
  "https://sub.example.org/",
  "https://example.org.evil.net/",
  "https://localhost/",
  "https://office.internal/",
  "https://10.0.0.1/",
  "https://[::1]/",
  "https://2130706433/",
  "https://local/",
  "file:///tmp/story",
])("rejects an unapproved article before requesting %s", async (url) => {
  const request = vi.fn(async () => new Response());
  const approved = url.includes("example.org") ? host : new URL(url).hostname;
  expect(await retrieveArticle(url, approved, request)).toMatchObject({
    error: "Article destination not approved",
  });
  expect(request).not.toHaveBeenCalled();
});

it("validates every hop and never forwards cookies or credentials", async () => {
  const request = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.headers).toEqual({ Accept: "text/html, text/plain" });
    expect(init.redirect).toBe("manual");
    return new Response(null, {
      status: 302,
      headers: {
        Location: url === link ? "../next" : "//other.org/",
        "Set-Cookie": "secret=1",
      },
    });
  });
  expect(await retrieveArticle(link, host, request)).toEqual({
    error: "Article destination not approved",
  });
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    link,
    "https://example.org/next",
  ]);
  expect(request.mock.calls[0][1].signal).toBe(request.mock.calls[1][1].signal);
});

it("bounds redirect loops and releases unused bodies", async () => {
  const cancel = vi.fn();
  const request = vi.fn(
    async () =>
      new Response(new ReadableStream({ cancel }), {
        status: 307,
        headers: { Location: link },
      }),
  );
  expect(await retrieveArticle(link, host, request)).toEqual({
    error: "Too many article redirects",
  });
  expect(cancel).toHaveBeenCalledTimes(4);
});

it("cancels a body on overflow regardless of the advertised length", async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_ARTICLE_BYTES + 1));
    },
    cancel,
  });
  const result = await retrieveArticle(
    link,
    host,
    async () =>
      new Response(stream, {
        headers: { "Content-Type": "text/html", "Content-Length": "1" },
      }),
  );
  expect(result).toEqual({
    error: "Article response exceeds the 524288-byte limit",
  });
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("cancels a stalled read at the shared deadline", async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  const reading = Promise.withResolvers<void>();
  const body = new ReadableStream(
    {
      pull() {
        reading.resolve();
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  const result = retrieveArticle(
    link,
    host,
    async () =>
      new Response(body, { headers: { "Content-Type": "text/plain" } }),
    controller.signal,
  );
  await reading.promise;
  controller.abort();
  await expect(result).resolves.toEqual({
    error: "Article deadline exceeded",
    retry: true,
  });
  expect(cancel).toHaveBeenCalledTimes(1);
});

it.each([
  [206, "text/html", "Incomplete article response"],
  [200, "application/pdf", "Unsupported article content type"],
  [200, "application/json", "Unsupported article content type"],
  [401, "text/plain", "Article HTTP 401"],
  [503, "text/html", "Article HTTP 503"],
] as const)(
  "rejects HTTP %i %s without returning the response body",
  async (status, type, error) => {
    const request = async () =>
      new Response("Private details", {
        status,
        headers: { "Content-Type": type },
      });
    expect(await retrieveArticle(link, host, request)).toMatchObject({ error });
  },
);
