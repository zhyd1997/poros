import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluateGates,
  loadThresholds,
  validateCoverageResults,
} from "./coverage.mjs";

const selected = [{ name: "@workspace/core", runner: "node" }];
const realThresholds = JSON.parse(
  readFileSync(new URL("./coverage-thresholds.json", import.meta.url), "utf8"),
);

function metric(pct, total = 100, covered = pct) {
  return { pct, total, covered };
}

function fileStats(pct = 95) {
  return {
    lines: metric(pct),
    branches: metric(pct === 95 ? 90 : pct),
    functions: metric(pct === 95 ? 96 : pct),
    statements: null,
  };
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
      "dist/engine.js": fileStats(),
      "dist/scheduler/index.js": fileStats(),
    },
    ...overrides,
  };
}

function writeThresholds(value) {
  const dir = mkdtempSync(join(tmpdir(), "poros-coverage-"));
  const path = join(dir, "coverage-thresholds.json");
  writeFileSync(
    path,
    typeof value === "string" ? value : JSON.stringify(value),
  );
  return path;
}

test("missing coverage threshold configuration fails", () => {
  assert.throws(
    () => loadThresholds(join(tmpdir(), "missing-coverage-thresholds.json")),
    /missing/,
  );
});

test("malformed coverage threshold configuration fails", () => {
  assert.throws(
    () => loadThresholds(writeThresholds("{not-json")),
    /malformed/,
  );
});

test("empty workspaces object is rejected", () => {
  assert.throws(
    () => loadThresholds(writeThresholds({ workspaces: {} })),
    /nonempty object/,
  );
});

test("nonnumeric threshold values are rejected", () => {
  const broken = structuredClone(realThresholds);
  broken.workspaces["@workspace/core"].lines = "oops";
  assert.throws(() => loadThresholds(writeThresholds(broken)), /finite number/);
});

test("missing workspace thresholds are rejected", () => {
  const broken = structuredClone(realThresholds);
  delete broken.workspaces["@workspace/core"];
  assert.throws(
    () => loadThresholds(writeThresholds(broken)),
    /missing workspace/,
  );
});

test("unknown workspace names are rejected", () => {
  const broken = structuredClone(realThresholds);
  broken.workspaces["@workspace/unknown"] = {
    lines: 80,
    branches: 80,
    functions: 80,
  };
  assert.throws(
    () => loadThresholds(writeThresholds(broken)),
    /unknown workspace/,
  );
});

test("empty workspace threshold objects are rejected", () => {
  const broken = structuredClone(realThresholds);
  broken.workspaces["@workspace/core"] = {};
  assert.throws(
    () => loadThresholds(writeThresholds(broken)),
    /nonempty threshold/,
  );
});

test("unknown metric names are rejected", () => {
  const broken = structuredClone(realThresholds);
  broken.workspaces["@workspace/core"].tokens = 90;
  assert.throws(
    () => loadThresholds(writeThresholds(broken)),
    /unknown metric/,
  );
});

test("threshold values outside [0, 100] are rejected", () => {
  const broken = structuredClone(realThresholds);
  broken.workspaces["@workspace/core"].lines = 101;
  assert.throws(() => loadThresholds(writeThresholds(broken)), /\[0, 100\]/);
});

test("malformed high-risk rules are rejected before evaluation", () => {
  const broken = structuredClone(realThresholds);
  broken.highRiskModules[0].patterns = [];
  assert.throws(
    () => loadThresholds(writeThresholds(broken)),
    /nonempty array/,
  );
});

test("real threshold configuration loads", () => {
  const loaded = loadThresholds();
  assert.equal(loaded.workspaces["@workspace/core"].lines, 88);
  assert.equal(typeof loaded.notes, "string");
});

test("1% coverage cannot pass through an empty or malformed threshold definition", () => {
  const onePct = coreResult({
    totals: {
      lines: metric(1),
      branches: metric(1),
      functions: metric(1),
      statements: null,
    },
    files: {
      "dist/engine.js": fileStats(1),
      "dist/scheduler/index.js": fileStats(1),
    },
  });
  assert.throws(
    () => loadThresholds(writeThresholds({ workspaces: {} })),
    /nonempty object/,
  );
  const failures = evaluateGates([onePct], { workspaces: {} }, selected);
  assert.match(failures.join("\n"), /no applicable threshold definition/);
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

test("invalid coverage counts fail validation", () => {
  const failures = validateCoverageResults(
    [
      coreResult({
        totals: {
          lines: { pct: 90, total: 10.5, covered: 9 },
          branches: metric(90),
          functions: metric(96),
          statements: null,
        },
      }),
    ],
    selected,
  );
  assert.match(failures.join("\n"), /nonnegative integers/);
});

test("covered counts above total fail validation", () => {
  const failures = validateCoverageResults(
    [
      coreResult({
        files: {
          "dist/engine.js": {
            lines: { pct: 100, total: 10, covered: 11 },
            branches: metric(90),
            functions: metric(96),
            statements: null,
          },
        },
      }),
    ],
    selected,
  );
  assert.match(failures.join("\n"), /covered count exceeds total/);
});

test("inconsistent reported percentages fail validation", () => {
  const failures = validateCoverageResults(
    [
      coreResult({
        totals: {
          lines: { pct: 12, total: 100, covered: 95 },
          branches: metric(90),
          functions: metric(96),
          statements: null,
        },
      }),
    ],
    selected,
  );
  assert.match(failures.join("\n"), /inconsistent/);
});

test("partial group execution does not require unselected workspaces", () => {
  const failures = evaluateGates([coreResult()], realThresholds, selected);
  assert.deepEqual(failures, []);
});

test("missing selected workspace fails gates", () => {
  const failures = evaluateGates([], realThresholds, selected);
  assert.match(failures.join("\n"), /missing from coverage results/);
});

test("high-risk rule matching no files fails", () => {
  const failures = evaluateGates(
    [
      coreResult({
        files: {
          "dist/other.js": fileStats(),
        },
      }),
    ],
    realThresholds,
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
        files: {
          "dist/engine.js": {
            lines: metric(100, 0, 0),
            branches: metric(100, 0, 0),
            functions: metric(100, 0, 0),
            statements: null,
          },
        },
      }),
    ],
    selected,
  );
  assert.deepEqual(failures, []);
});
