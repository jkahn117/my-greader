import { readFileSync } from "node:fs";
import cloudflareLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { bindings } from "cf/config";
import { defineConfig } from "vite-plus";

// Development auth and the optional local analytics credential are serve-only.
export default defineConfig(({ command, mode }) => ({
  plugins: [
    cloudflare({
      remoteBindings: false,
      config(config) {
        if (command !== "serve" || mode !== "development" || !config.worker) {
          return config;
        }
        return {
          ...config,
          worker: {
            ...config.worker,
            env: {
              ...config.worker.env,
              DEV_MODE: bindings.text("true"),
              SUMMARY_DEMO_PAGE: bindings.text(
                readFileSync("test/fixtures/summary-article.html", "utf8"),
              ),
              CF_API_TOKEN: bindings.secret(),
            },
          },
        };
      },
    }),
    react(),
  ],
  // cf uploads build source maps; the Wrangler deployment did not upload them.
  environments: { ssr: { build: { sourcemap: false } } },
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
