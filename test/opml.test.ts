import { expect, it } from "vitest";
import { parseOpml } from "../src/lib/opml";

it("keeps valid Feeds alongside empty outlines and prefers title to text", () => {
  const feeds = parseOpml(`<opml><body>
    <outline/>
    <outline text="Empty Folder"/>
    <outline xmlUrl="https://example.org/rss"/>
    <outline title="Feed" text="Fallback" xmlUrl="https://other.org/rss" htmlUrl="https://other.org"/>
  </body></opml>`);
  expect(feeds).toEqual([
    {
      feedUrl: "https://example.org/rss",
      title: null,
      folder: null,
      htmlUrl: null,
    },
    {
      feedUrl: "https://other.org/rss",
      title: "Feed",
      folder: null,
      htmlUrl: "https://other.org",
    },
  ]);
});

it("uses the nearest Folder without assigning it to later siblings", () => {
  const feeds = parseOpml(`<opml><body>
    <outline text="Outer">
      <outline text="Inner">
        <outline text="Deep" xmlUrl="https://example.org/rss"/>
      </outline>
    </outline>
    <outline text="Unfiled" xmlUrl="https://other.org/rss"/>
  </body></opml>`);
  expect(feeds).toMatchObject([
    { title: "Deep", folder: "Inner" },
    { title: "Unfiled", folder: null },
  ]);
});

it("returns no Feeds for malformed XML", () => {
  expect(parseOpml("not xml <<<")).toEqual([]);
});
