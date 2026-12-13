import { defineConfig } from "drizzle-kit";
import { globSync } from "node:fs";

// Miniflare stores the default local D1 database under a content-addressed path.
const localDatabases = globSync(
  ".cloudflare/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite",
).filter((file) => !file.endsWith("metadata.sqlite"));
const [localDb] = localDatabases;

if (!localDb || localDatabases.length !== 1) {
  throw new Error(
    "Expected one local D1 database in .cloudflare/state. Apply the local migrations first.",
  );
}

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  dbCredentials: { url: localDb },
});
