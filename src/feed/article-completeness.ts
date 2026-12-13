import { parseHTML } from "linkedom";

/** Publishers can put excerpts in full Feed fields and on linked pages. */
export function endsInTeaser(text: string): boolean {
  return /(?:read more|continue reading|read (?:the )?full (?:post|article)|…|\.{3})[\s.→…»\]]*$/i.test(
    text.slice(-512).replaceAll(/\s+/g, " "),
  );
}

/** Decode markup and entities only in the tail, keeping the source intact. */
export function completeFeedBody(body: string | null): string | null {
  if (!body?.trim()) {
    return null;
  }
  const tail = body.trimEnd().slice(-512);
  try {
    const text = /[<&]/.test(tail)
      ? parseHTML(`<html><body>${tail}</body></html>`).document.body.textContent
      : tail;
    return endsInTeaser(text ?? "") ? null : body;
  } catch {
    // A malformed fragment should require retrieval, not fail the Feed poll.
    return null;
  }
}
