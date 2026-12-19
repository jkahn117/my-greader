/** @jsxImportSource react */
import DOMPurify from "dompurify";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReaderItemResponse } from "../../shared/dashboard-api";
import { ApiError, apiGet } from "../lib/api";
import { Button } from "./ui/button";

/** Only article links may resolve relative to a trusted protocol on the original URL. */
export function webLink(
  value: string | null,
  base?: string,
): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const url = URL.parse(value, base);
  return url?.protocol === "https:" || url?.protocol === "http:"
    ? url.href
    : undefined;
}

/** Mounted per selected Item, so loading or switching never displays the previous body. */
export function ReaderContent({
  itemId,
  original,
}: {
  itemId: string;
  original?: string;
}) {
  const [detail, setDetail] = useState<
    ReaderItemResponse | "unavailable" | "error"
  >();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void apiGet<ReaderItemResponse>(
      `/app/api/reader/items/${encodeURIComponent(itemId)}`,
    ).then(
      (response) => {
        if (active) {
          setDetail(response);
        }
      },
      (error: unknown) => {
        if (active) {
          setDetail(
            error instanceof ApiError && error.status === 404
              ? "unavailable"
              : "error",
          );
        }
      },
    );
    return () => {
      active = false;
    };
  }, [itemId, attempt]);

  if (detail === undefined) {
    return (
      <p role="status" className="text-supporting text-muted-foreground">
        Loading article…
      </p>
    );
  }
  if (detail === "unavailable") {
    return (
      <p role="status" className="text-supporting text-muted-foreground">
        This item is no longer available in Starred.
      </p>
    );
  }
  if (detail === "error") {
    return (
      <div className="flex items-center gap-2">
        <p role="alert" className="text-sm text-destructive">
          Could not load the article.
        </p>
        <Button
          variant="link"
          onClick={() => {
            setDetail(undefined);
            setAttempt((previous) => previous + 1);
          }}
        >
          Try again
        </Button>
      </div>
    );
  }
  return (
    <>
      {detail.fullTextPending && (
        <p role="status" className="mb-3 text-supporting text-muted-foreground">
          Full text pending
        </p>
      )}
      <ArticleMarkup detail={detail} original={original} />
    </>
  );
}

/** Keep readable formatting from either body without scripts, styles or embedded media. */
function sanitizeArticle(content: string | null, original?: string) {
  if (!content) {
    return null;
  }
  const fragment = DOMPurify.sanitize(content, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: [
      "p",
      "div",
      "br",
      "hr",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "strong",
      "b",
      "em",
      "i",
      "del",
      "sup",
      "sub",
      "a",
      "blockquote",
      "pre",
      "code",
      "ul",
      "ol",
      "li",
      "figure",
      "figcaption",
    ],
    ALLOWED_ATTR: ["href"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
  for (const link of fragment?.querySelectorAll("a") ?? []) {
    const href = webLink(link.getAttribute("href"), original);
    if (href) {
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    } else {
      link.replaceWith(...link.childNodes);
    }
  }
  return fragment?.textContent?.trim() ? fragment : null;
}

/** Fall back to the Feed if no extracted text survives sanitization. */
function ArticleMarkup({
  detail,
  original,
}: {
  detail: ReaderItemResponse;
  original?: string;
}) {
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    body.current?.replaceChildren(
      sanitizeArticle(detail.fullText, original) ??
        sanitizeArticle(detail.feedContent, original) ??
        "No article text available in this feed.",
    );
  }, [detail, original]);

  return <div ref={body} className="reader-content" />;
}
