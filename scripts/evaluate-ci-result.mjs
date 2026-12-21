#!/usr/bin/env node
/**
 * Evaluate the aggregate CI result from upstream job outcomes.
 *
 * Usage:
 *   node scripts/evaluate-ci-result.mjs
 *
 * Reads DETECT_RESULT, DETECT_FULL, DETECT_FALLBACK, and per-job
 * RESULT/REQUIRED environment variables.
 */
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { JOBS } from "./detect-affected.mjs";

const VALID_RESULTS = new Set([
  "success",
  "failure",
  "cancelled",
  "skipped",
  "timed_out",
]);

function rawEnv(env, name) {
  if (!Object.prototype.hasOwnProperty.call(env, name)) return undefined;
  return env[name];
}

export function parseBooleanFlag(value, name) {
  if (value === undefined || value === null) {
    return { ok: false, error: `${name} is missing` };
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "") {
    return { ok: false, error: `${name} is empty` };
  }
  if (normalized === "true") return { ok: true, value: true };
  if (normalized === "false") return { ok: true, value: false };
  return { ok: false, error: `${name} is malformed: ${value}` };
}

export function parseJobResult(value, name) {
  if (value === undefined || value === null) {
    return { ok: false, error: `${name} is missing` };
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "") {
    return { ok: false, error: `${name} is empty` };
  }
  if (!VALID_RESULTS.has(normalized)) {
    return { ok: false, error: `${name} has unexpected value "${value}"` };
  }
  return { ok: true, value: normalized };
}

export function collectFromEnv(env = process.env) {
  const errors = [];
  const detectResult = parseJobResult(
    rawEnv(env, "DETECT_RESULT"),
    "DETECT_RESULT",
  );
  if (!detectResult.ok) errors.push(detectResult.error);

  const detectFull = parseBooleanFlag(
    rawEnv(env, "DETECT_FULL"),
    "DETECT_FULL",
  );
  const detectFallback = parseBooleanFlag(
    rawEnv(env, "DETECT_FALLBACK"),
    "DETECT_FALLBACK",
  );
  if (detectResult.ok && detectResult.value === "success") {
    if (!detectFull.ok) errors.push(detectFull.error);
    if (!detectFallback.ok) errors.push(detectFallback.error);
  }

  const jobs = [];
  for (const name of JOBS) {
    const resultKey = `${name.toUpperCase()}_RESULT`;
    const requiredKey = `${name.toUpperCase()}_REQUIRED`;
    const result = parseJobResult(rawEnv(env, resultKey), resultKey);
    const required = parseBooleanFlag(rawEnv(env, requiredKey), requiredKey);
    if (!result.ok) errors.push(result.error);
    if (!required.ok) errors.push(required.error);
    jobs.push({
      name,
      result: result.ok ? result.value : "",
      required: required.ok ? required.value : null,
    });
  }

  return {
    detectResult: detectResult.ok ? detectResult.value : "",
    detectFull: detectFull.ok ? detectFull.value : null,
    detectFallback: detectFallback.ok ? detectFallback.value : null,
    jobs,
    errors,
  };
}

export function evaluateCiResult({
  detectResult,
  detectFull,
  detectFallback,
  jobs,
  errors = [],
} = {}) {
  const failures = [...errors];
  if (detectResult !== "success") {
    failures.push(
      `change detection finished with result "${detectResult || "missing"}"`,
    );
  } else if (detectFull !== true && detectFull !== false) {
    failures.push("change detection outputs are incomplete: DETECT_FULL");
  } else if (detectFallback !== true && detectFallback !== false) {
    failures.push("change detection outputs are incomplete: DETECT_FALLBACK");
  }

  const seen = new Set();
  for (const job of jobs || []) {
    if (!job?.name) {
      failures.push("a validation group is missing a name");
      continue;
    }
    seen.add(job.name);
    if (job.required !== true && job.required !== false) {
      failures.push(`${job.name} required flag is missing or malformed`);
      continue;
    }
    const result = job.result || "missing";
    if (!VALID_RESULTS.has(result)) {
      failures.push(`${job.name} has unexpected result "${result}"`);
      continue;
    }
    if (result === "cancelled") {
      failures.push(`${job.name} was cancelled`);
      continue;
    }
    if (job.required) {
      if (result === "success") continue;
      if (result === "skipped") {
        failures.push(`${job.name} was required but skipped`);
        continue;
      }
      failures.push(`${job.name} finished with result "${result}"`);
      continue;
    }
    if (result === "skipped" || result === "success") continue;
    failures.push(
      `${job.name} was not required but finished with result "${result}"`,
    );
  }

  for (const name of JOBS) {
    if (!seen.has(name)) {
      failures.push(`validation group ${name} is missing`);
    }
  }

  return {
    ok: failures.length === 0,
    failures,
  };
}

function writeSummary(evaluation, input) {
  const dest = process.env.GITHUB_STEP_SUMMARY;
  if (!dest) return;
  const lines = [
    "## CI result",
    "",
    `- Change detection: ${input.detectResult || "missing"}`,
    ...(input.jobs || []).map(
      (job) =>
        `- ${job.name}: ${job.result || "missing"} (${job.required === true ? "required" : job.required === false ? "optional" : "unknown"})`,
    ),
    "",
  ];
  if (!evaluation.ok) {
    lines.push("Failures:");
    for (const failure of evaluation.failures) lines.push(`- ${failure}`);
    lines.push("");
  }
  appendFileSync(dest, lines.join("\n"));
}

const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) {
  const input = collectFromEnv();
  const evaluation = evaluateCiResult(input);
  writeSummary(evaluation, input);
  if (!evaluation.ok) {
    console.error("CI result failed:");
    for (const failure of evaluation.failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log("CI result passed.");
}

export { JOBS };
