import type { SummaryInput } from "./summary-inference";

/** Stand-ins for the two local demos. No development article request leaves the Worker. */
export function fixturePage(url: string, page?: string) {
  if (url === "https://flaviocopes.com/demo-journal") {
    return new Response(
      "I kept forgetting what I had tried. Now I end each day by writing down one thing I learned and one question to revisit tomorrow.",
      { headers: { "Content-Type": "text/plain" } },
    );
  }
  if (url === "https://example.org/full" && page) {
    return new Response(page, { headers: { "Content-Type": "text/html" } });
  }
  return new Response(null, { status: 403 });
}

/** Require the relevant prompt and article evidence before returning a scripted example. */
export function fixtureInference(_model: string, input: SummaryInput) {
  const [instructions, article] = input.messages;
  if (
    article.content.includes("invalidate a product page by tag") &&
    /customer|developer/i.test(instructions.content) &&
    /example/i.test(instructions.content)
  ) {
    return {
      response:
        "Tag-based invalidation clears one product page instead of the entire cache. For example, a shop can update a price while customers still get cached pages for other products.",
    };
  }
  if (
    article.content.includes("one question to revisit tomorrow") &&
    /short narrative/i.test(instructions.content) &&
    /not (?:a )?bullet/i.test(instructions.content)
  ) {
    return {
      response:
        "A brief daily journal makes it easier to pick up where you left off. Write down one thing you learned and a question to revisit tomorrow.",
    };
  }
  return { response: "Local fixture summary" };
}
