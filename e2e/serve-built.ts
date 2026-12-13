import { readBuildOutput } from "@cloudflare/build-output-utils";
import { Miniflare, Response } from "miniflare";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { databaseId, localD1, persistTo } from "./local-d1.ts";

const output = await readBuildOutput(process.cwd());
const { config, bundleDir, assetsDir } = output.workers.default;
const { manifest, assets, exports: workerExports, env } = config;
if (
  output.rootConfig.buildContext.mode !== "production" ||
  !manifest ||
  !bundleDir ||
  !assetsDir
) {
  throw new Error(
    "Build the production Worker and client before starting browser tests",
  );
}
if (env?.DB?.type !== "d1" || "DEV_MODE" in env) {
  throw new Error(
    "The production bundle must declare D1 and must not declare development auth",
  );
}
const workflow = workerExports?.FeedPollingWorkflow;
if (workflow?.type !== "workflow") {
  throw new Error("The production bundle must declare FeedPollingWorkflow");
}
const localBindings = Object.fromEntries(
  Object.entries(env).filter(
    ([, binding]) => binding.type === "text" || binding.type === "rate-limit",
  ),
);
const analytics = env.ANALYTICS;
if (analytics?.type !== "analytics-engine-dataset") {
  throw new Error("The production bundle must declare ANALYTICS");
}

localD1(["migrations", "apply", databaseId, "--dir", "drizzle"]);

const modules = Object.fromEntries(
  await Promise.all(
    Object.entries(manifest.modules).map(async ([path, { type }]) => {
      const contents = await readFile(join(bundleDir, path));
      return [
        path,
        {
          type,
          contents:
            type === "wasm" || type === "data" ? contents : contents.toString(),
        },
      ];
    }),
  ),
);

// Override bindings only in the local simulator. Never modify the production build output.
const runtime = new Miniflare({
  host: "127.0.0.1",
  port: 5176,
  resourcePersistencePath: join(persistTo, "v3"),
  telemetry: { enabled: false },
  workers: [
    {
      config: {
        name: config.name,
        compatibilityDate: config.compatibilityDate,
        compatibilityFlags: config.compatibilityFlags,
        exports: { FeedPollingWorkflow: workflow },
        manifest: {
          mainModule: manifest.mainModule,
          modulesRoot: bundleDir,
          modules,
        },
        assets: { ...assets, directory: assetsDir, hasUserWorker: true },
        env: {
          ...localBindings,
          DB: { type: "d1", id: databaseId },
          ANALYTICS: { type: "analytics-engine-dataset", name: analytics.name },
          CF_ACCESS_AUD: { type: "text", value: "test-audience" },
          CF_ACCESS_ISSUER: {
            type: "text",
            value: "https://test-team.cloudflareaccess.com",
          },
          DEV_MODE: { type: "text", value: "true" },
          ANALYTICS_ENABLED: { type: "text", value: "false" },
        },
      },
      dev: {
        outboundService: {
          type: "fetcher",
          handler: () =>
            new Response("Network disabled in browser tests", { status: 503 }),
        },
      },
    },
  ],
});

try {
  console.log(`Browser test server: ${await runtime.ready}`);
} catch (error) {
  await runtime.dispose();
  throw error;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void runtime.dispose();
  });
}
