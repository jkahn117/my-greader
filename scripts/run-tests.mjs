import { spawn } from "node:child_process";

const suites = ["test:development", "test:production-auth", "test:release"];

const results = await Promise.all(
  suites.map(
    (suite) =>
      new Promise((resolve) => {
        const child = spawn("pnpm", ["run", suite], {
          stdio: "inherit",
          shell: process.platform === "win32",
        });

        child.once("error", (error) => {
          process.stderr.write(`Failed to start ${suite}: ${error}\n`);
          resolve({ suite, code: 1 });
        });
        child.once("close", (code, signal) => {
          resolve({ suite, code: code ?? (signal ? 1 : 0) });
        });
      }),
  ),
);

const failures = results.filter(({ code }) => code !== 0);
if (failures.length > 0) {
  process.stderr.write(
    `Failed test suites: ${failures.map(({ suite }) => suite).join(", ")}\n`,
  );
  process.exitCode = 1;
}
