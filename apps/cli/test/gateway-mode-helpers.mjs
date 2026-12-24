import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const bin = fileURLToPath(new URL("../bin/poros", import.meta.url));
export const GATEWAY_TOKEN = "pgw_cli_test_token_0123456789abcdef";

export function workspace(t, config) {
  const dir = mkdtempSync(join(tmpdir(), "poros-cli-gw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (config !== undefined) {
    writeFileSync(join(dir, "poros.json"), JSON.stringify(config));
  }
  return dir;
}

export function runCli(dir, args, envOverrides = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.EXA_API_KEY;
  delete cleanEnv.FIRECRAWL_API_KEY;
  delete cleanEnv.JOBSPIPE_API_KEY;
  delete cleanEnv.POROS_EXECUTION_MODE;
  delete cleanEnv.POROS_GATEWAY_URL;
  delete cleanEnv.POROS_GATEWAY_TOKEN;
  delete cleanEnv.POROS_GATEWAY_ALLOW_INSECURE_LOCAL;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: dir,
      env: { ...cleanEnv, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("CLI subprocess timed out"));
    }, 10_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
