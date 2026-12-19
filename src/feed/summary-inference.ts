import { extractArticle } from "./article-extraction";
import type { ArticlePage } from "./article";
import { promptBytes } from "../shared/summary-settings";

export interface SummarySource {
  content: string | null;
  prompt: string;
  extension: string;
}

/** Validate the complete request before spending a daily reservation. */
export function prepareInference(
  source: SummarySource,
  page?: ArticlePage,
): { error: string } | { instructions: string; article: string } {
  const extracted = extractArticle("text", source.content, page);
  if ("error" in extracted) {
    return extracted;
  }
  const article = extracted.content;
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
  return { instructions, article };
}
