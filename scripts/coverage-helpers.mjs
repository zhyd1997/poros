import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const selected = [{ name: "@workspace/core", runner: "node" }];
export const realThresholds = JSON.parse(
  readFileSync(new URL("./coverage-thresholds.json", import.meta.url), "utf8"),
);

export function metric(pct, total = 100, covered = pct) {
  return { pct, total, covered };
}

export function fileStats(pct = 95) {
  return {
    lines: metric(pct),
    branches: metric(pct === 95 ? 90 : pct),
    functions: metric(pct === 95 ? 96 : pct),
    statements: null,
  };
}

export function coreResult(overrides = {}) {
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

export function writeThresholds(value) {
  const dir = mkdtempSync(join(tmpdir(), "poros-coverage-"));
  const path = join(dir, "coverage-thresholds.json");
  writeFileSync(
    path,
    typeof value === "string" ? value : JSON.stringify(value),
  );
  return path;
}
