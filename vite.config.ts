import cloudflareLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

// Browser tests use an isolated local database and explicit development auth.
// The override is serve-only so production builds never inherit the bypass.
export default defineConfig(({ command, mode }) => ({
  plugins: [
    cloudflare(
      command === "serve" && mode === "e2e"
        ? {
            persistState: { path: ".wrangler/e2e" },
            remoteBindings: false,
            config: {
              vars: { DEV_MODE: "true", ANALYTICS_ENABLED: "false" },
            },
          }
        : command === "serve" && mode === "development"
          ? { config: { vars: { DEV_MODE: "true" } } }
          : {},
    ),
    react(),
  ],
  fmt: {
    printWidth: 80,
    semi: true,
    singleQuote: false,
    tabWidth: 2,
    trailingComma: "all",
    useTabs: false,
  },
  lint: {
    extends: [cloudflareLint],
    env: cloudflareLint.env,
    options: {
      reportUnusedDisableDirectives: "error",
      typeAware: true,
      typeCheck: false,
    },
    ignorePatterns: cloudflareLint.ignorePatterns,
  },
}));
