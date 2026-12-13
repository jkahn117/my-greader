import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { html } from "hono/html";
import {
  integer,
  minValue,
  number,
  object,
  optional,
  pipe,
  safeParse,
  string,
  strictTuple,
} from "valibot";
import { removeHiddenText } from "../lib/readability";
import { endsInTeaser } from "./article-completeness";
import { summaryText } from "./summaries";

import { summaryModels, promptBytes } from "../shared/summary-settings";

const models = new Set<string>(summaryModels);
const tokens = optional(pipe(number(), integer(), minValue(0)));
const usageSchema = object({
  usage: object({ prompt_tokens: tokens, completion_tokens: tokens }),
});
const responseSchema = object({
  response: string(),
  tool_calls: optional(strictTuple([])),
  usage: optional(object({ prompt_tokens: tokens, completion_tokens: tokens })),
});

export type SummaryInput = {
  messages: Array<{ role: "system" | "user"; content: string }>;
  max_tokens: number;
};

export interface SummarySource {
  content: string | null;
  model: string;
  prompt: string;
  extension: string;
}

/** Keep block boundaries and code whitespace without serializing tags or attributes. */
function plainText(root: Node): string {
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

/** Remove non-article material before Readability can discard visibility attributes. */
function articleText(
  content: string,
  format: "feed" | "html" | "plain",
): string | null {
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
  return (
    new Readability(document, { serializer: plainText }).parse()?.content ??
    null
  );
}

/** Validate the complete request before spending a daily reservation. */
export function prepareInference(
  source: SummarySource,
  page?: { content: string; format: "html" | "plain" },
): { error: string } | { input: SummaryInput } {
  if (!models.has(source.model)) {
    return { error: "Unsupported summary model" };
  }
  let article: string | null;
  try {
    article = page
      ? articleText(page.content, page.format)
      : articleText(source.content ?? "", "feed");
    if (
      page &&
      (!article ||
        article === articleText(source.content ?? "", "feed") ||
        endsInTeaser(article) ||
        /^(?:access denied|please (?:log|sign) in)|(?:sign in|log in|subscribe|register) to (?:continue|read|unlock)|(?:enable|requires?) javascript/i.test(
          article,
        ))
    ) {
      return { error: "Article incomplete or access restricted" };
    }
  } catch {
    return { error: "Article extraction failed" };
  }
  const instructions = [source.prompt.trim(), source.extension.trim()]
    .filter(Boolean)
    .join("\n\n");
  if (!article || !source.prompt.trim()) {
    return { error: "Missing article text or default prompt" };
  }
  const encoder = new TextEncoder();
  if (
    encoder.encode(article).length > 24_000 ||
    encoder.encode(instructions).length > promptBytes
  ) {
    return { error: "Article or prompt exceeds input limit" };
  }
  return {
    input: {
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: article },
      ],
      max_tokens: 1024,
    },
  };
}

/** Reject malformed results and never persist model HTML or tool calls as instructions. */
export function inferenceResult(value: unknown) {
  const result = safeParse(responseSchema, value);
  if (!result.success) {
    const reported = safeParse(usageSchema, value);
    return {
      text: null,
      usage: reported.success ? reported.output.usage : undefined,
    };
  }
  return {
    text: summaryText(result.output.response),
    usage: result.output.usage,
  };
}
