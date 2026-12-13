import { array, object, optional, safeParse, string, unknown } from "valibot";
import { XMLParser } from "fast-xml-parser";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ParsedFeed {
  feedUrl: string;
  title: string | null;
  htmlUrl: string | null;
  folder: string | null;
}

// The parser normalizes outline children to arrays. Validate one node at a
// time so an empty or malformed outline cannot discard its siblings.
const outlines = array(unknown());
const documentSchema = object({
  opml: object({ body: object({ outline: outlines }) }),
});
const outlineSchema = object({
  "@_xmlUrl": optional(string()),
  "@_htmlUrl": optional(string()),
  "@_text": optional(string()),
  "@_title": optional(string()),
  outline: optional(outlines),
});

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Parses an OPML document and returns a flat list of feed entries.
 *
 * - Folder structure is preserved as a single `folder` string (immediate parent name).
 * - Deeply nested folders use the nearest ancestor that has no `xmlUrl`.
 * - Outlines missing `xmlUrl` are treated as folders, not feeds.
 * - Malformed XML or empty body returns an empty array (no throw).
 */
export function parseOpml(xml: string): Array<ParsedFeed> {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    // Always return outline children as an array for consistent access
    isArray: (name: string) => name === "outline",
  });

  let parsed: unknown;

  try {
    parsed = parser.parse(xml);
  } catch {
    return [];
  }

  const doc = safeParse(documentSchema, parsed);
  if (!doc.success) {
    return [];
  }

  const feeds: Array<ParsedFeed> = [];

  for (const node of doc.output.opml.body.outline) {
    walkOutline(node, null, feeds);
  }

  return feeds;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function walkOutline(
  value: unknown,
  folder: string | null,
  feeds: Array<ParsedFeed>,
) {
  const parsed = safeParse(outlineSchema, value);
  if (!parsed.success) {
    return;
  }
  const node = parsed.output;
  const xmlUrl = node["@_xmlUrl"]?.trim();

  if (xmlUrl) {
    // Feed outline — xmlUrl present means it's a subscribable feed
    feeds.push({
      feedUrl: xmlUrl,
      title: node["@_title"] ?? node["@_text"] ?? null,
      htmlUrl: node["@_htmlUrl"]?.trim() ?? null,
      folder,
    });

    return;
  }

  // Folder outline — recurse with this node's label as the new folder name
  const folderName = node["@_title"] ?? node["@_text"] ?? folder;
  for (const child of node.outline ?? []) {
    walkOutline(child, folderName, feeds);
  }
}
