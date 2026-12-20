import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateAuditGates,
  parsePnpmAuditOutput,
} from "../../../scripts/security-scan.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function validCounts(overrides = {}) {
  return { critical: 0, high: 0, moderate: 0, low: 0, info: 0, ...overrides };
}

test("parsePnpmAuditOutput rejects malformed, empty, error-payload, and missing-metadata outputs", () => {
  assert.equal(parsePnpmAuditOutput({ error: new Error("ENOENT"), stdout: "" }).ok, false);
  assert.equal(parsePnpmAuditOutput({ status: 1, stdout: "", stderr: "network error" }).ok, false);
  assert.equal(parsePnpmAuditOutput({ status: 0, stdout: "{not-json" }).ok, false);
  assert.equal(parsePnpmAuditOutput({ status: 0, stdout: "[]" }).ok, false);
  assert.equal(
    parsePnpmAuditOutput({
      status: 1,
      stdout: JSON.stringify({ error: { summary: "registry 503" } }),
    }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({
      status: 0,
      stdout: JSON.stringify({ advisories: {} }),
    }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({
      status: 0,
      stdout: JSON.stringify({
        metadata: { vulnerabilities: validCounts({ high: -1 }) },
        advisories: {},
      }),
    }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({
      status: 0,
      stdout: JSON.stringify({ metadata: { vulnerabilities: validCounts() } }),
    }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({
      status: 2,
      stdout: JSON.stringify({
        metadata: { vulnerabilities: validCounts() },
        advisories: {},
      }),
      stderr: "unexpected failure",
    }).ok,
    false,
  );
});

test("parsePnpmAuditOutput accepts valid zero-finding audit output", () => {
  const res = parsePnpmAuditOutput({
    status: 0,
    stdout: JSON.stringify({
      metadata: { vulnerabilities: validCounts() },
      advisories: {},
    }),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.advisories, []);
  assert.deepEqual(evaluateAuditGates(res, res), []);
});

test("parsePnpmAuditOutput classifies complete path set before truncating display paths", () => {
  const payload = {
    metadata: { vulnerabilities: validCounts({ high: 1 }) },
    advisories: {
      "1": {
        id: 1,
        github_advisory_id: "GHSA-test-0001",
        module_name: "example-pkg",
        severity: "high",
        title: "Synthetic advisory",
        patched_versions: ">=2.0.0",
        recommendation: "Upgrade example-pkg",
        findings: [
          {
            paths: [
              "apps__web>pkg-a>example-pkg",
              "packages__db>pkg-b>example-pkg",
              "packages__ui>pkg-c>example-pkg",
              "apps__gateway>pkg-d>example-pkg",
            ],
          },
        ],
      },
    },
  };
  const parsed = parsePnpmAuditOutput({ status: 1, stdout: JSON.stringify(payload) });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.advisories[0].totalPaths, 4);
  assert.equal(parsed.advisories[0].paths.length, 3);
  assert.equal(parsed.advisories[0].hasPorosProdPath, true);

  const failures = evaluateAuditGates(parsed, null);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /example-pkg/);
});

test("evaluateAuditGates fails closed on prod or dev audit failures", () => {
  const failed = parsePnpmAuditOutput({ status: 1, stdout: "", stderr: "offline" });
  const ok = parsePnpmAuditOutput({
    status: 0,
    stdout: JSON.stringify({
      metadata: { vulnerabilities: validCounts() },
      advisories: {},
    }),
  });
  assert.equal(evaluateAuditGates(failed, ok).length, 1);
  assert.equal(evaluateAuditGates(ok, failed).length, 1);
});

test("security-scan CLI emits strictly valid JSON under --skip-audit --json", () => {
  const proc = spawnSync(
    process.execPath,
    ["scripts/security-scan.mjs", "--skip-audit", "--json"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(proc.status, 0, proc.stderr);
  const parsed = JSON.parse(proc.stdout);
  assert.equal(parsed.dependencyAudit.prod, null);
  assert.equal(parsed.dependencyAudit.dev, null);
  assert.deepEqual(parsed.gateFailures, []);
});
