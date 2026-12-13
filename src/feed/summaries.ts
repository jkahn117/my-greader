import { html } from "hono/html";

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
