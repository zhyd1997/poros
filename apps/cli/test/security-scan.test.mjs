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
  assert.equal(
    parsePnpmAuditOutput({ error: new Error("ENOENT"), stdout: "" }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({ status: 1, stdout: "", stderr: "network error" }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({ status: 0, stdout: "{not-json" }).ok,
    false,
  );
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
      1: {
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
  const parsed = parsePnpmAuditOutput({
    status: 1,
    stdout: JSON.stringify(payload),
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.advisories[0].totalPaths, 4);
  assert.equal(parsed.advisories[0].paths.length, 3);
  assert.equal(parsed.advisories[0].hasPorosProdPath, true);

  const failures = evaluateAuditGates(parsed, null);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /example-pkg/);
});

test("evaluateAuditGates fails closed on prod or dev audit failures", () => {
  const failed = parsePnpmAuditOutput({
    status: 1,
    stdout: "",
    stderr: "offline",
  });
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

test("parsePnpmAuditOutput rejects inconsistent counts/advisories, invalid severities, malformed findings/paths, fractional counts, signals, and error payloads", () => {
  const baseAdv = (overrides = {}) => ({
    id: 1,
    github_advisory_id: "GHSA-test-0001",
    module_name: "example-pkg",
    severity: "high",
    title: "Synthetic advisory",
    findings: [{ paths: ["apps__gateway>example-pkg"] }],
    ...overrides,
  });

  // Non-zero high count with empty advisories
  const emptyHigh = parsePnpmAuditOutput({
    status: 1,
    stdout: JSON.stringify({
      metadata: { vulnerabilities: validCounts({ high: 1 }) },
      advisories: {},
    }),
  });
  assert.equal(emptyHigh.ok, false);
  assert.equal(evaluateAuditGates(emptyHigh, null).length, 1);

  // High count with only moderate advisory record
  assert.equal(
    parsePnpmAuditOutput({
      status: 1,
      stdout: JSON.stringify({
        metadata: { vulnerabilities: validCounts({ high: 1, moderate: 1 }) },
        advisories: { 1: baseAdv({ severity: "moderate" }) },
      }),
    }).ok,
    false,
  );

  // Zero count with hidden high advisory record
  assert.equal(
    parsePnpmAuditOutput({
      status: 1,
      stdout: JSON.stringify({
        metadata: { vulnerabilities: validCounts() },
        advisories: { 1: baseAdv({ severity: "high" }) },
      }),
    }).ok,
    false,
  );

  // Unexpected exit status and signal-terminated subprocess
  const validZero = JSON.stringify({
    metadata: { vulnerabilities: validCounts() },
    advisories: {},
  });
  const validOneHigh = JSON.stringify({
    metadata: { vulnerabilities: validCounts({ high: 1 }) },
    advisories: { 1: baseAdv() },
  });
  assert.equal(
    parsePnpmAuditOutput({ status: 2, stdout: validOneHigh }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({ status: 127, stdout: validZero }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({ status: null, stdout: validZero }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({
      status: null,
      signal: "SIGTERM",
      stdout: validZero,
    }).ok,
    false,
  );

  // Fractional, NaN/null, and negative counts
  for (const bad of [1.5, -1, "1", null]) {
    assert.equal(
      parsePnpmAuditOutput({
        status: 1,
        stdout: JSON.stringify({
          metadata: { vulnerabilities: validCounts({ high: bad }) },
          advisories: {},
        }),
      }).ok,
      false,
    );
  }

  // Error payload alongside otherwise valid metadata
  assert.equal(
    parsePnpmAuditOutput({
      status: 1,
      stdout: JSON.stringify({
        error: { summary: "upstream error" },
        metadata: { vulnerabilities: validCounts() },
        advisories: {},
      }),
    }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({
      status: 1,
      stdout: JSON.stringify({
        errors: ["audit failed"],
        metadata: { vulnerabilities: validCounts() },
        advisories: {},
      }),
    }).ok,
    false,
  );
  assert.equal(
    parsePnpmAuditOutput({
      status: 1,
      stdout: JSON.stringify({
        code: "ERR_PNPM_AUDIT_BAD_RESPONSE",
        metadata: { vulnerabilities: validCounts() },
        advisories: {},
      }),
    }).ok,
    false,
  );

  // Invalid advisory severities, malformed findings, and invalid paths
  for (const badAdv of [
    null,
    baseAdv({ severity: "SEVERE" }),
    baseAdv({ severity: "HIGH" }),
    baseAdv({ module_name: "" }),
    baseAdv({ github_advisory_id: undefined, id: undefined }),
    baseAdv({ findings: "not-an-array" }),
    baseAdv({ findings: [] }),
    baseAdv({ findings: [null] }),
    baseAdv({ findings: [{ paths: [] }] }),
    baseAdv({ findings: [{ paths: [""] }] }),
    baseAdv({ findings: [{ paths: [123] }] }),
    baseAdv({ findings: [{ paths: ["bad\npath"] }] }),
  ]) {
    assert.equal(
      parsePnpmAuditOutput({
        status: 1,
        stdout: JSON.stringify({
          metadata: { vulnerabilities: validCounts({ high: 1 }) },
          advisories: { 1: badAdv },
        }),
      }).ok,
      false,
    );
  }
});

test("parsePnpmAuditOutput accepts multi-instance counts with single advisory and Starter Kit-only prod policy", () => {
  const parsed = parsePnpmAuditOutput({
    status: 1,
    stdout: JSON.stringify({
      metadata: { vulnerabilities: validCounts({ high: 3 }) },
      advisories: {
        1: {
          id: 1,
          github_advisory_id: "GHSA-starter-0001",
          module_name: "starter-pkg",
          severity: "high",
          title: "Starter-only synthetic advisory",
          findings: [
            {
              paths: [
                "apps__web>a>starter-pkg",
                "packages__db>b>starter-pkg",
                "packages__ui>c>starter-pkg",
              ],
            },
          ],
        },
      },
    }),
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.advisories[0].hasPorosProdPath, false);
  assert.deepEqual(evaluateAuditGates(parsed, null), []);

  // Defense-in-depth gate check against forged inconsistent parsed result
  const forged = {
    ok: true,
    counts: validCounts({ high: 1 }),
    advisories: [],
  };
  assert.equal(evaluateAuditGates(forged, null).length, 1);
  assert.equal(evaluateAuditGates(null, forged).length, 1);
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
