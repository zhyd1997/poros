import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { collectFromEnv, evaluateCiResult } from "./evaluate-ci-result.mjs";

const script = fileURLToPath(
  new URL("./evaluate-ci-result.mjs", import.meta.url),
);

function completeEnv(overrides = {}) {
  return {
    DETECT_RESULT: "success",
    DETECT_FULL: "false",
    DETECT_FALLBACK: "false",
    SEARCH_RESULT: "success",
    SEARCH_REQUIRED: "true",
    GATEWAY_RESULT: "success",
    GATEWAY_REQUIRED: "true",
    MCP_RESULT: "success",
    MCP_REQUIRED: "true",
    WEB_RESULT: "skipped",
    WEB_REQUIRED: "false",
    QUALITY_RESULT: "success",
    QUALITY_REQUIRED: "true",
    LOCKFILE_RESULT: "skipped",
    LOCKFILE_REQUIRED: "false",
    ...overrides,
  };
}

function evaluateEnv(env) {
  return evaluateCiResult(collectFromEnv(env));
}

function runCli(env) {
  return spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("successful complete validation passes", () => {
  const evaluation = evaluateEnv(completeEnv());
  assert.equal(evaluation.ok, true);
  assert.equal(runCli(completeEnv()).status, 0);
});

test("missing WEB_REQUIRED with a skipped Web job fails", () => {
  const env = completeEnv();
  delete env.WEB_REQUIRED;
  const evaluation = evaluateEnv(env);
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /WEB_REQUIRED is missing/);
  assert.notEqual(runCli(env).status, 0);
});

test("missing MCP_REQUIRED fails", () => {
  const env = completeEnv();
  delete env.MCP_REQUIRED;
  const evaluation = evaluateEnv(env);
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /MCP_REQUIRED is missing/);
});

test("empty required flags fail", () => {
  const evaluation = evaluateEnv(completeEnv({ WEB_REQUIRED: "" }));
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /WEB_REQUIRED is empty/);
});

test("invalid required flags fail", () => {
  const evaluation = evaluateEnv(completeEnv({ WEB_REQUIRED: "yes" }));
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /WEB_REQUIRED is malformed/);
});

test("missing upstream results fail", () => {
  const env = completeEnv();
  delete env.MCP_RESULT;
  const evaluation = evaluateEnv(env);
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /MCP_RESULT is missing/);
});

test("unexpected result values fail", () => {
  const evaluation = evaluateEnv(completeEnv({ MCP_RESULT: "neutral" }));
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /unexpected value/);
});

test("missing validation groups fail", () => {
  const evaluation = evaluateCiResult({
    detectResult: "success",
    detectFull: false,
    detectFallback: false,
    jobs: [
      { name: "search", result: "success", required: true },
      { name: "gateway", result: "success", required: true },
    ],
  });
  assert.equal(evaluation.ok, false);
  assert.match(
    evaluation.failures.join("\n"),
    /validation group mcp is missing/,
  );
});

test("required job unexpectedly skipped fails", () => {
  const evaluation = evaluateEnv(
    completeEnv({ WEB_RESULT: "skipped", WEB_REQUIRED: "true" }),
  );
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /web was required but skipped/);
});

test("explicitly optional job skipped passes", () => {
  const evaluation = evaluateEnv(
    completeEnv({
      SEARCH_RESULT: "skipped",
      SEARCH_REQUIRED: "false",
      GATEWAY_RESULT: "skipped",
      GATEWAY_REQUIRED: "false",
      MCP_RESULT: "skipped",
      MCP_REQUIRED: "false",
      WEB_RESULT: "success",
      WEB_REQUIRED: "true",
    }),
  );
  assert.equal(evaluation.ok, true);
});

test("failed detection fails", () => {
  const evaluation = evaluateEnv(completeEnv({ DETECT_RESULT: "failure" }));
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /change detection finished/);
});

test("canceled upstream job fails", () => {
  const evaluation = evaluateEnv(completeEnv({ SEARCH_RESULT: "cancelled" }));
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /cancelled/);
});

test("incomplete detection outputs fail even when detection reports success", () => {
  const env = completeEnv();
  delete env.DETECT_FULL;
  const evaluation = evaluateEnv(env);
  assert.equal(evaluation.ok, false);
  assert.match(evaluation.failures.join("\n"), /DETECT_FULL is missing/);
});

test("lightweight CI still requires quality and complete detection flags", () => {
  const env = completeEnv({
    SEARCH_RESULT: "skipped",
    SEARCH_REQUIRED: "false",
    GATEWAY_RESULT: "skipped",
    GATEWAY_REQUIRED: "false",
    MCP_RESULT: "skipped",
    MCP_REQUIRED: "false",
  });
  assert.equal(evaluateEnv(env).ok, true);
  for (const override of [
    { QUALITY_RESULT: "skipped" },
    { QUALITY_RESULT: "failure" },
    { DETECT_FALLBACK: "" },
    { LOCKFILE_REQUIRED: "" },
  ]) {
    assert.equal(evaluateEnv({ ...env, ...override }).ok, false);
  }
});
