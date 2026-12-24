import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const bin = fileURLToPath(new URL("../bin/poros", import.meta.url));
export const env = { ...process.env };
delete env.EXA_API_KEY;
export const secret = "test-only-cli-credential";
export function workspace(t, config) {
  const dir = mkdtempSync(join(tmpdir(), "poros-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (config !== undefined)
    writeFileSync(join(dir, "poros.json"), JSON.stringify(config));
  return dir;
}
export function run(dir, args, overrides = {}) {
  const proc = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    env: { ...env, ...overrides },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(proc.error);
  return { code: proc.status, stdout: proc.stdout, stderr: proc.stderr };
}
export function json(dir, args, code = 0, overrides = {}) {
  const result = run(dir, [...args, "--format=json"], overrides);
  assert.equal(result.code, code, result.stderr);
  assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret));
  const body = JSON.parse(result.stdout);
  assert.equal(body.schemaVersion, 1);
  return { body, stderr: result.stderr };
}
export const demo = {
  schemaVersion: 1,
  providers: { mock: { enabled: true } },
  request: { query: "Engineer" },
};
