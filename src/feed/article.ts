import { readBoundedResponse } from "./response-body";

export const MAX_ARTICLE_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const redirects = new Set([301, 302, 303, 307, 308]);
const privateSuffix =
  /(?:^|\.)(?:localhost|local|internal|lan|home|corp|arpa|onion|test|example|invalid)$/;

export type ArticleFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;
export interface ArticlePage {
  url: string;
  content: string;
  format: "html" | "plain";
}
type ArticleResult = ArticlePage | { error: string; retry?: boolean };

/** Restrict eligibility and the application-rendered link to web articles. */
export function articleUrl(value: string | null): URL | null {
  if (!value || !URL.canParse(value)) {
    return null;
  }
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password
    ? url
    : null;
}

/** Restrict retrieval to the approved DNS name, not IP literals, alternate ports or sibling hosts. */
function destination(value: string | null, approved: string): URL | null {
  const url = articleUrl(value);
  if (!url || url.protocol !== "https:" || url.port) {
    return null;
  }
  const host = url.hostname.replace(/\.$/, "");
  if (
    host !== approved ||
    host.length > 253 ||
    privateSuffix.test(host) ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(
      host,
    )
  ) {
    return null;
  }
  url.hostname = host;
  url.hash = "";
  return url;
}

/** Fetch a single public page. Never forward incoming headers, redirect cookies or error bodies. */
export async function retrieveArticle(
  link: string | null,
  approved: string,
  request: ArticleFetch = fetch,
  signal = AbortSignal.timeout(10_000),
): Promise<ArticleResult> {
  let url = destination(link, approved);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!url) {
        return { error: "Article destination not approved" };
      }
      signal.throwIfAborted();
      const response = await request(url.href, {
        redirect: "manual",
        signal,
        headers: { Accept: "text/html, text/plain" },
      });
      const { status, headers } = response;
      const type = headers
        .get("content-type")
        ?.split(";")[0]
        .trim()
        .toLowerCase();
      if (
        status === 200 &&
        !headers.has("content-range") &&
        (type === "text/html" || type === "text/plain")
      ) {
        const content = await readBoundedResponse(
          response,
          MAX_ARTICLE_BYTES,
          "Article",
          signal,
        );
        if (content === null) {
          return {
            error: `Article response exceeds the ${MAX_ARTICLE_BYTES}-byte limit`,
          };
        }
        const length = headers.get("content-length");
        if (
          length &&
          !headers.has("content-encoding") &&
          Number(length) > new TextEncoder().encode(content).length
        ) {
          return { error: "Incomplete article response" };
        }
        if (!content.trim() || content.includes("\uFFFD")) {
          return { error: "Empty or undecodable article" };
        }
        return {
          url: url.href,
          content,
          format: type === "text/html" ? "html" : "plain",
        };
      }
      void response.body?.cancel().catch(() => {});
      if (redirects.has(status)) {
        const location = headers.get("location");
        url =
          location && URL.canParse(location, url)
            ? destination(new URL(location, url).href, approved)
            : null;
        continue;
      }
      if (status === 206 || headers.has("content-range")) {
        return { error: "Incomplete article response" };
      }
      if (status === 200) {
        return { error: "Unsupported article content type" };
      }
      return {
        error: `Article HTTP ${status}`,
        retry: status === 408 || status === 429 || status >= 500,
      };
    }
    return { error: "Too many article redirects" };
  } catch {
    return {
      error: signal.aborted
        ? "Article deadline exceeded"
        : "Article request failed",
      retry: true,
    };
  }
}
