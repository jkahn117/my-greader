import { html } from "hono/html";
import { articleUrl } from "./article";

/** Enforce the same output bound at completion and on older stored results. */
export function summaryText(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length > 8192 ||
    !value.trim() ||
    value.includes("\0")
  ) {
    return null;
  }
  return value.trim();
}

/** Treat stored model output as plain text, even for completed summaries. */
export function renderSummary(
  value: unknown,
  link: string | null,
): string | null {
  const text = summaryText(value);
  const url = articleUrl(link);
  if (!url || !text) {
    return null;
  }
  return html`<p><strong>AI summary</strong></p>
    <p>${text}</p>
    <p><a href="${url.href}">Read original article</a></p>`.toString();
}
