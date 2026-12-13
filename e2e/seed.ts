import { readFileSync } from "node:fs";
import { array, literal, minLength, object, parse, pipe } from "valibot";
import { databaseId, localD1 } from "./local-d1.ts";

/** Seed the isolated browser-test database before mutating it. */
export function seed(
  file:
    | "seed-feeds.sql"
    | "seed-tokens.sql"
    | "seed-invalid-feed.sql"
    | "seed-summaries.sql",
) {
  const sql = readFileSync(new URL(file, import.meta.url), "utf8");
  const result = localD1(["raw", databaseId, `--sql=${sql}`]);
  parse(
    pipe(array(object({ success: literal(true) })), minLength(1)),
    JSON.parse(result),
  );
}
