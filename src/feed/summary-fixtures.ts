import type { SummaryInput } from "./summary-model";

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
  const instructions = input.system ?? input.messages[0].content;
  const article = input.messages.at(-1)?.content ?? "";
  const text = fixtureText(instructions, article);
  return input.system === undefined
    ? { response: text }
    : {
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      };
}

/** Match the demo content independently of the model's wire format. */
function fixtureText(instructions: string, article: string) {
  if (
    article.includes("invalidate a product page by tag") &&
    /customer|developer/i.test(instructions) &&
    /example/i.test(instructions)
  ) {
    return "Tag-based invalidation clears one product page instead of the entire cache. For example, a shop can update a price while customers still get cached pages for other products.";
  }
  if (
    article.includes("one question to revisit tomorrow") &&
    /short narrative/i.test(instructions) &&
    /not (?:a )?bullet/i.test(instructions)
  ) {
    return "A brief daily journal makes it easier to pick up where you left off. Write down one thing you learned and a question to revisit tomorrow.";
  }
  return "Local fixture summary";
}
