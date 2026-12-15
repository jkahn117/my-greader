import { readdir } from "node:fs/promises";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import {
  array,
  literal,
  object,
  safeParse,
  strictTuple,
  string,
} from "valibot";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const accountIdPattern = /^[0-9a-f]{32}$/;
const historyResponse = object({
  success: literal(true),
  errors: strictTuple([]),
  result: strictTuple([
    object({
      success: literal(true),
      results: array(object({ name: string() })),
    }),
  ]),
});

/** Read the same default production output that Playwright and cf use. */
async function readTarget() {
  const { rootConfig, workers } = await readBuildOutput(process.cwd());
  const { config, bundleDir, assetsDir } = workers.default;
  const { buildContext, settings } = rootConfig;
  if (
    buildContext.mode !== "production" ||
    buildContext.isPreview ||
    !config.manifest ||
    !bundleDir ||
    !assetsDir ||
    !config.env ||
    "DEV_MODE" in config.env
  ) {
    throw new Error(
      "Expected a production Worker build with assets and no DEV_MODE",
    );
  }

  const { DB, CF_ACCOUNT_ID: account } = config.env;
  if (DB?.type !== "d1" || !DB.id || !uuid.test(DB.id)) {
    throw new Error(
      "The built Worker's DB binding must have an explicit D1 UUID",
    );
  }
  if (
    account?.type !== "text" ||
    !accountIdPattern.test(account.value) ||
    (settings?.accountId !== undefined && settings.accountId !== account.value)
  ) {
    throw new Error(
      "The built Worker must declare a consistent Cloudflare account ID",
    );
  }
  return { accountId: account.value, databaseId: DB.id };
}

/** A fixed SELECT keeps this check read-only even if given a write-capable token. */
export async function requireCurrentHistory(
  { accountId, databaseId }: Awaited<ReturnType<typeof readTarget>>,
  env: NodeJS.ProcessEnv,
  expected: Array<string>,
) {
  if (
    accountId !== env.CLOUDFLARE_ACCOUNT_ID ||
    databaseId !== env.CLOUDFLARE_D1_DATABASE_ID
  ) {
    throw new Error(
      "The built D1 target does not match the production GitHub environment",
    );
  }
  const token = env.CLOUDFLARE_D1_READ_TOKEN;
  if (!token) {
    throw new Error("Missing production D1 read token");
  }

  if (expected.length === 0) {
    throw new Error(
      "No drizzle/*.sql files found; cannot verify D1 migration history",
    );
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ sql: "SELECT name FROM d1_migrations" }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(
      `Cannot read d1_migrations (HTTP ${response.status}). Verify the database, token, and migration table.`,
    );
  }
  const parsed = safeParse(historyResponse, await response.json());
  if (!parsed.success) {
    throw new Error(
      "Cloudflare did not return a successful D1 migration history query",
    );
  }

  const rows = parsed.output.result[0].results;
  const applied = new Set(rows.map(({ name }) => name));
  const pending = expected.filter((name) => !applied.has(name));
  const unknown = [...applied].filter((name) => !expected.includes(name));
  const problems = [];
  if (pending.length) {
    problems.push(`Pending D1 migrations: ${pending.join(", ")}`);
  }
  if (unknown.length) {
    problems.push(
      `Unknown applied D1 migrations: ${unknown.map((name) => JSON.stringify(name)).join(", ")}`,
    );
  }
  if (applied.size !== rows.length) {
    problems.push("Duplicate filenames in D1 migration history");
  }
  if (problems.length) {
    throw new Error(problems.join("\n"));
  }
}

/** Check the deployment target before opening any production connection. */
async function main() {
  const mode = process.argv[2];
  if (mode !== "--validate-build" && mode !== "--check-history") {
    throw new Error("Use --validate-build or --check-history");
  }
  const target = await readTarget();
  if (mode === "--validate-build") {
    process.stdout.write("Built Worker declares an explicit D1 target\n");
    return;
  }
  const files = (await readdir("drizzle", { withFileTypes: true })).filter(
    ({ name }) => !name.startsWith(".") && name.endsWith(".sql"),
  );
  if (files.some((file) => !file.isFile())) {
    throw new Error("All drizzle/*.sql migrations must be regular files");
  }
  const expected = files.map(({ name }) => name).sort();
  await requireCurrentHistory(target, process.env, expected);
  process.stdout.write(
    `Production D1 migration history is current (${expected.length} files)\n`,
  );
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    // Do not print raw API responses or auth options to the workflow log.
    const message =
      error instanceof Error && !(error instanceof SyntaxError)
        ? error.message
        : "Could not read D1 release status";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
