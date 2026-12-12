import { fileURLToPath } from "node:url";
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
    ignorePatterns: [
      ...cloudflareLint.ignorePatterns,
      ".agent/**",
      ".agents/**",
      ".claude/**",
      ".codex/**",
      ".continue/**",
      ".cursor/**",
      ".gemini/**",
      ".opencode/**",
      ".pi/**",
      ".roo/**",
      ".windsurf/**",
      "tools/oxlint/anti-slop/**",
    ],
    jsPlugins: [
      "@shadcn/lint",
      {
        name: "anti-slop",
        specifier: fileURLToPath(
          new URL("./tools/oxlint/anti-slop/index.ts", import.meta.url),
        ),
      },
    ],
    rules: {
      "oxc/no-accumulating-spread": "error",
      "anti-slop/no-array-filter-map": "error",
      "anti-slop/no-reduce-accumulator-copy": "error",
      "anti-slop/no-chained-type-assertions": "error",
      "anti-slop/no-conditional-empty-object-spread": "error",
      "anti-slop/no-known-value-widening": "error",
      "anti-slop/no-module-mocking": "error",
      "anti-slop/no-object-parameters": "error",
      "anti-slop/no-reflect-apply": "error",
      "anti-slop/no-reflect-get": "error",
      "anti-slop/no-runtime-typeof": "error",
      "anti-slop/no-shape-in-symbol-names": "error",
      "anti-slop/no-unknown-parameters": "error",
      "anti-slop/no-unknown-returns": "error",
      "anti-slop/no-unknown-type-aliases": "error",
      "anti-slop/no-unsafe-dictionary-type": "error",
      "anti-slop/no-widen-then-assert": "error",
      "anti-slop/require-readable-spacing": "error",
      "anti-slop/require-safety-comment-for-type-assertion": "error",
    },
  },
}));
