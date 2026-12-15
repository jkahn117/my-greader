/** @jsxImportSource react */
import DOMPurify from "dompurify";
import { useLayoutEffect, useRef } from "react";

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

/** Insert only sanitized Feed markup, without scripts, styles or embedded media. */
export function ReaderContent({
  content,
  original,
}: {
  content: string | null;
  original?: string;
}) {
  const body = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const fragment = DOMPurify.sanitize(content ?? "", {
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
    body.current?.replaceChildren(
      fragment?.textContent?.trim()
        ? fragment
        : "No article text available in this feed.",
    );
  }, [content, original]);

  return <div ref={body} className="reader-content" />;
}
