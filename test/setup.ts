// Runs inside the Workers runtime before each test file.
// Applies D1 migrations so tests have the correct schema.
import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { beforeAll } from "vitest";
import { array, object, parse, string } from "valibot";

beforeAll(async () => {
  // TEST_MIGRATIONS is injected by vitest.config.ts as a JSON-stringified array
  const migrations: Array<D1Migration> = parse(
    array(object({ name: string(), queries: array(string()) })),
    JSON.parse(env.TEST_MIGRATIONS),
  );

  await applyD1Migrations(env.DB, migrations);
});
