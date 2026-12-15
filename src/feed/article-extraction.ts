import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { html } from "hono/html";
import { removeHiddenText } from "../lib/readability";
import { endsInTeaser } from "./article-completeness";
import type { ArticlePage } from "./article";

/** Keep block boundaries and code whitespace without serializing tags or attributes. */
function plainText(root: Node | null): string {
  const parts: Array<string> = [];
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!node) {
      break;
    }
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
    } else if (node.nodeType === 1) {
      if (/^(P|H[1-6]|BR|DIV|LI|PRE|TR|BLOCKQUOTE)$/.test(node.nodeName)) {
        parts.push("\n");
      }
      for (let child = node.lastChild; child; child = child.previousSibling) {
        pending.push(child);
      }
    }
  }
  return parts.join("").trim();
}

function isElement(node: Node): node is Element {
  return node.nodeType === 1;
}

/** Remove non-article material before Readability can discard visibility attributes. */
function readableBody(
  content: string,
  format: "feed" | "html" | "plain",
  pageUrl?: string,
): Element | null {
  const body =
    format === "plain" ? html`<pre>${content}</pre>`.toString() : content;
  const { document } = parseHTML(`<html><body>${body}</body></html>`);
  if (
    format === "html" &&
    (document.querySelector('input[type="password" i]') ||
      /"isAccessibleForFree"\s*:\s*"?false/i.test(content) ||
      (/<article\b/i.test(content) && !/<\/article\s*>/i.test(content)))
  ) {
    return null;
  }
  for (const element of document.querySelectorAll(
    "script,style,noscript,template,form,nav,head,title,meta,iframe,svg,canvas,object,embed",
  )) {
    element.remove();
  }
  removeHiddenText(document);
  // Readability resolves links and media against Linkedom's first <base>.
  if (pageUrl) {
    for (const element of document.querySelectorAll("base")) {
      element.remove();
    }
    const base = document.createElement("base");
    base.setAttribute("href", pageUrl);
    document.head.replaceChildren(base);
  }
  if (
    format === "html" &&
    !document.querySelector("article,main,[role=main]") &&
    document.querySelectorAll("p").length < 2
  ) {
    return null;
  }
  const comments = document.createTreeWalker(document, 128);
  const remove: Array<Node> = [];
  for (let node = comments.nextNode(); node; node = comments.nextNode()) {
    remove.push(node);
  }
  for (const node of remove) {
    node.parentNode?.removeChild(node);
  }
  const root = new Readability(document, { serializer: (node) => node }).parse()
    ?.content;
  return root && isElement(root) ? root : null;
}

/** Check the same visible text for both outputs. Extracted HTML still needs sanitizing before display. */
export function extractArticle(
  output: "text" | "html",
  feedBody: string | null,
  page?: ArticlePage,
): { error: string } | { content: string } {
  try {
    const root = page
      ? readableBody(
          page.content,
          page.format,
          output === "html" ? page.url : undefined,
        )
      : readableBody(feedBody ?? "", "feed");
    const article = plainText(root);
    const original = page
      ? plainText(readableBody(feedBody ?? "", "feed"))
      : "";
    if (
      page &&
      (!article ||
        article === original ||
        (output === "html" &&
          article.replaceAll(/\s+/g, " ").length <=
            original.replaceAll(/\s+/g, " ").length) ||
        endsInTeaser(article) ||
        (output === "html" &&
          /\b(?:available|reserved) (?:only )?(?:to|for) (?:paid )?subscribers(?: only)?[.!]?\s*$/i.test(
            article,
          )) ||
        /^(?:access denied|please (?:log|sign) in)|(?:sign in|log in|subscribe|register) to (?:continue|read|unlock)|(?:enable|requires?) javascript/i.test(
          article,
        ))
    ) {
      return { error: "Article incomplete or access restricted" };
    }
    return { content: output === "html" ? (root?.innerHTML ?? "") : article };
  } catch {
    return { error: "Article extraction failed" };
  }
}
