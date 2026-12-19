import { createLogger } from "@workers-powertools/logger";

export const FULL_TEXT_FIXTURE_URL = "https://example.org/local-full-text-demo";
export const FULL_TEXT_FIXTURE_FETCHED = "local full-text fixture fetched";

/** Serve one known page and deny all other URLs without going to the network. */
export async function fixtureFullTextPage(url: string): Promise<Response> {
  if (url !== FULL_TEXT_FIXTURE_URL) {
    return new Response(null, { status: 403 });
  }
  const log = createLogger({
    service: "my-greader",
    operation: "fixtureFullTextPage",
  });
  log.info(FULL_TEXT_FIXTURE_FETCHED);
  log.emit();
  return new Response(
    `<!doctype html><html lang="en"><head><title>Notes from a morning walk</title></head>
<body><nav>Unrelated navigation</nav><article>
<h1>Notes from a morning walk</h1>
<p>The river was high enough to cover the first step of the footbridge. We had set out to cross before breakfast, so we turned north and followed the path along the bank instead.</p>
<h2>What we found</h2>
<p>Under the willows we heard a <em>kingfisher</em> before we saw it. It waited on a low branch until the water cleared, then took a small fish from the shallows.</p>
<p>We marked the turn on <a href="https://example.org/river-map">the river map</a> for next time. At the far end of the path, the old wooden bench was dry enough to sit on while we ate the bread we had brought.</p>
</article></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}
