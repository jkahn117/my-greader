import { defineConfig, devices } from "@playwright/test";

// Browser acceptance tests run the production bundle with local-only fixtures.

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  retries: 0,
  // Tests mutate the same D1 fixtures, so files must not race each other.
  workers: 1,
  use: { baseURL: "http://localhost:5176" },
  webServer: {
    command: "node e2e/serve-built.ts",
    url: "http://localhost:5176/app/overview",
    reuseExistingServer: false,
    timeout: 180_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
