import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export const databaseId = "00000000-0000-4000-8000-000000000001";
export const persistTo = resolve(".cloudflare/e2e");

/** Test database commands always target a fixture UUID and a separate local store. */
export function localD1(args: string[]) {
  return execFileSync(
    "pnpm",
    ["exec", "cf", "d1", ...args, "--local", "--persist-to", persistTo],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CF_SEND_TELEMETRY: "false" },
    },
  );
}
