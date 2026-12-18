import { readBuildOutput } from "@cloudflare/build-output-utils";
import { createTestServer } from "@cloudflare/test-server";
import { bindings } from "cf/config";
import { fileURLToPath } from "node:url";

const projectDir = fileURLToPath(new URL("../", import.meta.url));

/** Runs the built Worker on loopback with disposable local D1 and no outbound fetch. */
export async function startApiServer() {
  const output = await readBuildOutput(projectDir);
  const { config, bundleDir, assetsDir } = output.workers.default;
  if (
    output.rootConfig.buildContext.mode !== "production" ||
    !bundleDir ||
    !assetsDir
  ) {
    throw new Error(
      "Build the production Worker and client before running API tests",
    );
  }
  if (config.env?.DB?.type !== "d1" || "DEV_MODE" in config.env) {
    throw new Error(
      "The API tests require production D1 configuration without DEV_MODE",
    );
  }

  const server = createTestServer({
    remoteBindings: false,
    containers: false,
    workers: [
      {
        projectDir,
        envOverrides: {
          DB: bindings.d1(),
          CF_ACCESS_AUD: bindings.text("api-test-audience"),
          CF_ACCESS_ISSUER: bindings.text("https://access.example.test"),
          CF_ACCOUNT_ID: bindings.text("0".repeat(32)),
          ANALYTICS_ENABLED: bindings.text("false"),
        },
      },
    ],
  });

  // The test server forwards Worker outbound fetches to Node's global fetch.
  // The Reader client keeps the original fetch for its loopback HTTP requests.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.reject(new Error("Outbound fetch is disabled in API tests"));
  const close = async () => {
    try {
      await server.close();
    } finally {
      globalThis.fetch = originalFetch;
    }
  };

  try {
    const { url } = await server.listen();
    const worker = server.getWorker();
    await worker.applyD1Migrations("DB", { dir: "drizzle" });
    const { DB: db } = await worker.getEnv<Pick<Env, "DB">>();
    return { url, db, [Symbol.asyncDispose]: close };
  } catch (error) {
    await close();
    throw error;
  }
}
