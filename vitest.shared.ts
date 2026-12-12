import path from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

interface TestConfigOptions {
  developmentAuth: boolean;
}

// Builds a local-only Workers test configuration with every variable fixed in source control.
export async function createWorkersTestConfig({
  developmentAuth,
}: TestConfigOptions) {
  // Wrangler validates the configured asset directory before Miniflare starts.
  await mkdir(path.join(import.meta.dirname, "dist/client"), {
    recursive: true,
  });
  const migrations = await readD1Migrations(
    path.join(import.meta.dirname, "drizzle"),
  );
  // Parse JSONC on the host, keeping filesystem access outside the Worker tests.
  const configPath = path.join(import.meta.dirname, "wrangler.jsonc");
  const errors: ParseError[] = [];
  const config: unknown = parse(await readFile(configPath, "utf8"), errors, {
    allowTrailingComma: true,
  });
  const [error] = errors;
  if (error) {
    throw new Error(
      `${configPath}:${error.offset}: ${printParseErrorCode(error.error)}`,
    );
  }

  return {
    plugins: [
      cloudflareTest({
        remoteBindings: false,
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Tests replace outbound services explicitly and may never reach the public network.
          outboundService() {
            throw new Error("Outbound network access is disabled in tests");
          },
          bindings: {
            TEST_MIGRATIONS: JSON.stringify(migrations),
            TEST_WRANGLER_CONFIG: JSON.stringify(config),
            DEV_MODE: developmentAuth ? "true" : "false",
            CF_ACCESS_AUD: "test-access-audience",
            CF_ACCESS_ISSUER: "https://test-team.cloudflareaccess.com",
            CF_API_TOKEN: "test-api-token",
            CF_ACCOUNT_ID: "test-account-id",
            DISPLAY_TIMEZONE: "UTC",
            ITEM_RETENTION_DAYS: "30",
            ANALYTICS_ENABLED: "false",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
    },
  };
}
