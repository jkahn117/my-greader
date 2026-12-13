import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

interface TestConfigOptions {
  developmentAuth: boolean;
}

// Builds a local-only Workers test configuration with every variable fixed in source control.
export async function createWorkersTestConfig({
  developmentAuth,
}: TestConfigOptions) {
  const migrations = await readD1Migrations(
    path.join(import.meta.dirname, "drizzle"),
  );
  return {
    plugins: [
      cloudflareTest({
        remoteBindings: false,
        config: "./cloudflare.config.ts",
        miniflare: {
          // Tests replace outbound services explicitly and may never reach the public network.
          outboundService() {
            throw new Error("Outbound network access is disabled in tests");
          },
          bindings: {
            TEST_MIGRATIONS: JSON.stringify(migrations),
            AI_SUMMARY_MODELS:
              "@cf/test/default, @cf/test/alternate, anthropic/claude-haiku-4.5",
            AI_GATEWAY_ID: "my-gateway",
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
