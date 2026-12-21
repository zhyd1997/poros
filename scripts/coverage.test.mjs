import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluateGates,
  loadThresholds,
  validateCoverageResults,
} from "./coverage.mjs";

const selected = [{ name: "@workspace/core", runner: "node" }];

function metric(pct, total = 100, covered = pct) {
  return { pct, total, covered };
}

function coreResult(overrides = {}) {
  return {
    workspace: "@workspace/core",
    runner: "node-v8",
    totals: {
      lines: metric(95),
      branches: metric(90),
      functions: metric(96),
      statements: null,
    },
    files: {
      "dist/engine.js": {
        lines: metric(95),
        branches: metric(90),
        functions: metric(96),
        statements: null,
      },
      "dist/scheduler/index.js": {
        lines: metric(95),
        branches: metric(90),
        functions: metric(96),
        statements: null,
      },
    },
    ...overrides,
  };
}

const thresholds = {
  workspaces: {
    "@workspace/core": { lines: 88, branches: 80, functions: 90 },
    "@workspace/gateway": {
      lines: 85,
      branches: 80,
      functions: 88,
      statements: 85,
    },
  },
  highRiskModules: [
    {
      name: "Core Engine & Scheduler",
      workspace: "@workspace/core",
      patterns: ["dist/engine.js", "dist/engine/", "dist/scheduler/"],
      min: { lines: 88, branches: 82, functions: 90 },
    },
  ],
};

test("missing coverage threshold configuration fails", () => {
  assert.throws(
    () => loadThresholds(join(tmpdir(), "missing-coverage-thresholds.json")),
    /missing/,
  );
});

test("malformed coverage threshold configuration fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "poros-coverage-"));
  const path = join(dir, "coverage-thresholds.json");
  writeFileSync(path, "{not-json");
  assert.throws(() => loadThresholds(path), /malformed/);
});

test("empty coverage reports fail validation", () => {
  const failures = validateCoverageResults(
    [
      {
        workspace: "@workspace/core",
        totals: {
          lines: metric(100, 0, 0),
          branches: metric(100, 0, 0),
          functions: metric(100, 0, 0),
          statements: null,
        },
        files: {},
      },
    ],
    selected,
  );
  assert.match(failures.join("\n"), /no coverage files/);
});

test("invalid coverage metrics fail validation", () => {
  const failures = validateCoverageResults(
    [
      coreResult({
        totals: {
          lines: { pct: Number.NaN, total: 10, covered: 9 },
          branches: metric(90),
          functions: metric(96),
          statements: null,
        },
      }),
    ],
    selected,
  );
  assert.match(failures.join("\n"), /invalid or non-finite/);
});

test("partial group execution does not require unselected workspaces", () => {
  const failures = evaluateGates([coreResult()], thresholds, selected);
  assert.deepEqual(failures, []);
});

test("missing selected workspace fails gates", () => {
  const failures = evaluateGates([], thresholds, selected);
  assert.match(failures.join("\n"), /missing from coverage results/);
});

test("high-risk rule matching no files fails", () => {
  const failures = evaluateGates(
    [
      coreResult({
        files: {
          "dist/other.js": {
            lines: metric(95),
            branches: metric(90),
            functions: metric(96),
            statements: null,
          },
        },
      }),
    ],
    thresholds,
    selected,
  );
  assert.match(failures.join("\n"), /matched 0 files/);
});

test("zero-denominator metrics remain valid", () => {
  const failures = validateCoverageResults(
    [
      coreResult({
        totals: {
          lines: metric(100, 0, 0),
          branches: metric(100, 0, 0),
          functions: metric(100, 0, 0),
          statements: null,
        },
      }),
    ],
    selected,
  );
  assert.deepEqual(failures, []);
});
