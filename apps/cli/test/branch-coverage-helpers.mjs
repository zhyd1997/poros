import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
export const BIN = resolve(ROOT, "apps/cli/bin/poros");

export function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      POROS_EXECUTION_MODE: "direct",
      ...envOverrides,
    },
  });
}
