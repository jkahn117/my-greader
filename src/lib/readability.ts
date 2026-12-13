import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

/** Readability strips inline styles, so discard explicitly hidden text first. */
export function removeHiddenText(document: Document) {
  for (const element of document.querySelectorAll(
    "[hidden],[inert],[aria-hidden=true i]",
  )) {
    element.remove();
  }
  for (const element of document.querySelectorAll("[style]")) {
    if (
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?)\s*(?:!important\s*)?(?:;|$)/i.test(
        element.getAttribute("style") ?? "",
      )
    ) {
      element.remove();
    }
  }
}

/**
 * Extracts the article body from HTML using Mozilla Readability.
 * Returns cleaned HTML on success, null if Readability couldn't parse it
 * (caller should fall back to the original content).
 *
 * Wraps bare article HTML in a minimal document — content:encoded is a
 * fragment, not a full page, so we give Readability enough structure to work.
 */
export function extractReadableContent(html: string): string | null {
  try {
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    removeHiddenText(document);
    const article = new Readability(document).parse();

    return article?.content ?? null;
  } catch {
    return null;
  }
}
