import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateCiResult } from "./evaluate-ci-result.mjs";

function jobs(overrides = {}) {
  const base = {
    search: { result: "success", required: true },
    gateway: { result: "success", required: true },
    mcp: { result: "success", required: true },
    web: { result: "skipped", required: false },
    quality: { result: "success", required: true },
    lockfile: { result: "skipped", required: false },
  };
  return Object.entries({ ...base, ...overrides }).map(([name, value]) => ({
    name,
    ...value,
  }));
}

test("passes when required jobs succeed and optional jobs skip", () => {
  const evaluation = evaluateCiResult({
    detectResult: "success",
    jobs: jobs(),
  });
  assert.equal(evaluation.ok, true);
});

test("fails when a required upstream job fails", () => {
  const evaluation = evaluateCiResult({
    detectResult: "success",
    jobs: jobs({ mcp: { result: "failure", required: true } }),
  });
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /mcp finished with result/);
});

test("allows intentionally skipped upstream jobs", () => {
  const evaluation = evaluateCiResult({
    detectResult: "success",
    jobs: jobs({
      search: { result: "skipped", required: false },
      gateway: { result: "skipped", required: false },
      mcp: { result: "skipped", required: false },
      web: { result: "success", required: true },
    }),
  });
  assert.equal(evaluation.ok, true);
});

test("fails when a selected required job is unexpectedly skipped", () => {
  const evaluation = evaluateCiResult({
    detectResult: "success",
    jobs: jobs({ web: { result: "skipped", required: true } }),
  });
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /web was required but skipped/);
});

test("fails when change detection fails", () => {
  const evaluation = evaluateCiResult({
    detectResult: "failure",
    jobs: jobs(),
  });
  assert.equal(evaluation.ok, false);
});

test("does not treat cancelled jobs as success", () => {
  const evaluation = evaluateCiResult({
    detectResult: "success",
    jobs: jobs({ search: { result: "cancelled", required: true } }),
  });
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /cancelled/);
});
