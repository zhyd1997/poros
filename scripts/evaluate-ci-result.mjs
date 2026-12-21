#!/usr/bin/env node
/**
 * Evaluate the aggregate CI result from upstream job outcomes.
 *
 * Usage:
 *   node scripts/evaluate-ci-result.mjs
 *
 * Reads DETECT_RESULT and per-job RESULT/REQUIRED environment variables.
 */
import { appendFileSync } from "node:fs";

const JOBS = ["search", "gateway", "mcp", "web", "quality", "lockfile"];

function envFlag(name) {
  return String(process.env[name] || "")
    .trim()
    .toLowerCase();
}

export function evaluateCiResult({ detectResult, jobs } = {}) {
  const failures = [];
  if (detectResult !== "success") {
    failures.push(
      `change detection finished with result "${detectResult || "missing"}"`,
    );
  }
  for (const job of jobs || []) {
    const required = Boolean(job.required);
    const result = job.result || "missing";
    if (result === "cancelled") {
      failures.push(`${job.name} was cancelled`);
      continue;
    }
    if (required) {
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
  return {
    ok: failures.length === 0,
    failures,
  };
}

function collectFromEnv() {
  return {
    detectResult: envFlag("DETECT_RESULT"),
    jobs: JOBS.map((name) => ({
      name,
      result: envFlag(`${name.toUpperCase()}_RESULT`),
      required: envFlag(`${name.toUpperCase()}_REQUIRED`) === "true",
    })),
  };
}

function writeSummary(evaluation, input) {
  const dest = process.env.GITHUB_STEP_SUMMARY;
  if (!dest) return;
  const lines = [
    "## CI result",
    "",
    `- Change detection: ${input.detectResult}`,
    ...input.jobs.map(
      (job) =>
        `- ${job.name}: ${job.result || "missing"} (${job.required ? "required" : "optional"})`,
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

const isDirectRun = process.argv[1]?.endsWith("evaluate-ci-result.mjs");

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
