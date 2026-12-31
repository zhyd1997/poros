#!/usr/bin/env node
/**
 * Unified code coverage runner and quality gate for Poros.
 *
 * - Node.js Test Runner workspaces (9): Node 22 native `--experimental-test-coverage`
 *   with LCOV output (Line, Branch, Function).
 * - Cloudflare Workers Vitest workspaces (2): `@vitest/coverage-istanbul`
 *   (Line, Branch, Function, Statement).
 *
 * Usage:
 *   node scripts/coverage.mjs [--report-only] [--workspace <name>] [--group <group>] [--out <path>]
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const THRESHOLDS_PATH = join(ROOT, "scripts", "coverage-thresholds.json");
const METRICS = ["lines", "branches", "functions", "statements"];

const WORKSPACES = [
  {
    name: "@workspace/core",
    dir: "packages/core",
    runner: "node",
    group: "search-engine",
  },
  {
    name: "@workspace/providers",
    dir: "packages/providers",
    runner: "node",
    group: "search-engine",
  },
  {
    name: "@workspace/llm",
    dir: "packages/llm",
    runner: "node",
    group: "search-engine",
  },
  {
    name: "@workspace/logger",
    dir: "packages/logger",
    runner: "node",
    group: "mcp",
  },
  {
    name: "@workspace/gateway-contracts",
    dir: "packages/gateway-contracts",
    runner: "node",
    group: "gateway",
  },
  {
    name: "@workspace/gateway-client",
    dir: "packages/gateway-client",
    runner: "node",
    group: "gateway",
  },
  {
    name: "@workspace/agent-runtime",
    dir: "packages/agent-runtime",
    runner: "node",
    group: "mcp",
  },
  {
    name: "poros-cli",
    dir: "apps/cli",
    runner: "node",
    group: "search-engine",
  },
  {
    name: "@workspace/mcp-server",
    dir: "packages/mcp-server",
    runner: "node",
    group: "mcp",
  },
  {
    name: "poros-mcp",
    dir: "apps/mcp-local",
    runner: "node",
    group: "mcp",
  },
  {
    name: "@workspace/gateway",
    dir: "apps/gateway",
    runner: "vitest",
    group: "gateway",
  },
  {
    name: "@workspace/mcp-worker",
    dir: "apps/mcp-worker",
    runner: "vitest",
    group: "mcp",
  },
];

function parseArgs(argv) {
  const opts = {
    reportOnly: false,
    workspaces: [],
    group: null,
    out: join(ROOT, "coverage", "summary.json"),
    outExplicit: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--report-only") opts.reportOnly = true;
    else if (arg === "--workspace" && argv[i + 1])
      opts.workspaces.push(argv[++i]);
    else if (arg === "--group" && argv[i + 1]) opts.group = argv[++i];
    else if (arg === "--out" && argv[i + 1]) {
      opts.out = resolve(ROOT, argv[++i]);
      opts.outExplicit = true;
    }
  }
  return opts;
}

function pct(covered, total) {
  if (total === 0) return 100;
  return Number(((covered / total) * 100).toFixed(2));
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function requiredMetricsForRunner(runner) {
  return runner === "vitest"
    ? ["lines", "branches", "functions", "statements"]
    : ["lines", "branches", "functions"];
}

function workspaceByName(name) {
  return WORKSPACES.find((ws) => ws.name === name);
}

function metricIssue(metric, label) {
  if (metric == null) return `${label} is unavailable`;
  if (!isPlainObject(metric)) return `${label} is structurally invalid`;
  if (
    !isFiniteNumber(metric.pct) ||
    !isFiniteNumber(metric.total) ||
    !isFiniteNumber(metric.covered)
  ) {
    return `${label} is invalid or non-finite`;
  }
  if (
    !isNonNegativeInteger(metric.total) ||
    !isNonNegativeInteger(metric.covered)
  ) {
    return `${label} counts must be finite nonnegative integers`;
  }
  if (metric.covered > metric.total) {
    return `${label} covered count exceeds total`;
  }
  if (metric.pct < 0 || metric.pct > 100) {
    return `${label} percentage is outside [0, 100]`;
  }
  const expected = pct(metric.covered, metric.total);
  if (Math.abs(metric.pct - expected) > 0.05) {
    return `${label} percentage ${metric.pct} is inconsistent with ${metric.covered}/${metric.total}`;
  }
  return null;
}

function thresholdValueIssue(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return `${label} must be a finite number`;
  }
  if (value < 0 || value > 100) {
    return `${label} must be within [0, 100]`;
  }
  return null;
}

function validateThresholdMap(map, runner, label) {
  if (!isPlainObject(map) || Object.keys(map).length === 0) {
    throw new Error(`${label} must be a nonempty threshold object`);
  }
  for (const metric of Object.keys(map)) {
    if (!METRICS.includes(metric)) {
      throw new Error(`${label} has unknown metric "${metric}"`);
    }
    const issue = thresholdValueIssue(map[metric], `${label} ${metric}`);
    if (issue) throw new Error(issue);
  }
  for (const metric of requiredMetricsForRunner(runner)) {
    if (map[metric] === undefined) {
      throw new Error(`${label} is missing required metric "${metric}"`);
    }
  }
}

function parseLcov(lcovText, workspaceDir) {
  const files = {};
  let current = null;
  for (const rawLine of lcovText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("SF:")) {
      let sf = line.slice(3).replace(/\\/g, "/");
      const absPrefix = join(ROOT, workspaceDir).replace(/\\/g, "/") + "/";
      if (sf.startsWith(absPrefix)) sf = sf.slice(absPrefix.length);
      current = {
        file: sf,
        lines: { total: 0, covered: 0 },
        branches: { total: 0, covered: 0 },
        functions: { total: 0, covered: 0 },
        statements: null,
      };
    } else if (!current) {
      continue;
    } else if (line.startsWith("LF:")) {
      current.lines.total = Number(line.slice(3));
    } else if (line.startsWith("LH:")) {
      current.lines.covered = Number(line.slice(3));
    } else if (line.startsWith("BRF:")) {
      current.branches.total = Number(line.slice(4));
    } else if (line.startsWith("BRH:")) {
      current.branches.covered = Number(line.slice(4));
    } else if (line.startsWith("FNF:")) {
      current.functions.total = Number(line.slice(4));
    } else if (line.startsWith("FNH:")) {
      current.functions.covered = Number(line.slice(4));
    } else if (line === "end_of_record") {
      files[current.file] = {
        lines: {
          ...current.lines,
          pct: pct(current.lines.covered, current.lines.total),
        },
        branches: {
          ...current.branches,
          pct: pct(current.branches.covered, current.branches.total),
        },
        functions: {
          ...current.functions,
          pct: pct(current.functions.covered, current.functions.total),
        },
        statements: null,
      };
      current = null;
    }
  }
  return files;
}

function summarizeFiles(files) {
  const totals = {
    lines: { total: 0, covered: 0 },
    branches: { total: 0, covered: 0 },
    functions: { total: 0, covered: 0 },
    statements: { total: 0, covered: 0, supported: false },
  };
  for (const entry of Object.values(files)) {
    totals.lines.total += entry.lines.total;
    totals.lines.covered += entry.lines.covered;
    totals.branches.total += entry.branches.total;
    totals.branches.covered += entry.branches.covered;
    totals.functions.total += entry.functions.total;
    totals.functions.covered += entry.functions.covered;
    if (entry.statements) {
      totals.statements.supported = true;
      totals.statements.total += entry.statements.total;
      totals.statements.covered += entry.statements.covered;
    }
  }
  return {
    lines: {
      ...totals.lines,
      pct: pct(totals.lines.covered, totals.lines.total),
    },
    branches: {
      ...totals.branches,
      pct: pct(totals.branches.covered, totals.branches.total),
    },
    functions: {
      ...totals.functions,
      pct: pct(totals.functions.covered, totals.functions.total),
    },
    statements: totals.statements.supported
      ? {
          total: totals.statements.total,
          covered: totals.statements.covered,
          pct: pct(totals.statements.covered, totals.statements.total),
        }
      : null,
  };
}

function runNodeCoverage(ws) {
  const wsDir = join(ROOT, ws.dir);
  const covDir = join(wsDir, "coverage");
  mkdirSync(covDir, { recursive: true });
  const lcovPath = join(covDir, "lcov.info");

  const proc = spawnSync(
    process.execPath,
    [
      "--test",
      "--experimental-test-coverage",
      "--test-coverage-include=dist/**",
      "--test-reporter=lcov",
      `--test-reporter-destination=${lcovPath}`,
      "--test-reporter=dot",
      "--test-reporter-destination=stdout",
      "test/*.test.mjs",
    ],
    {
      cwd: wsDir,
      encoding: "utf8",
      shell: true,
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (proc.status !== 0) {
    process.stderr.write(proc.stdout || "");
    process.stderr.write(proc.stderr || "");
    throw new Error(
      `Coverage test run failed for ${ws.name} (exit ${proc.status})`,
    );
  }
  const lcovText = readFileSync(lcovPath, "utf8");
  const files = parseLcov(lcovText, ws.dir);
  return {
    workspace: ws.name,
    dir: ws.dir,
    runner: "node-v8",
    totals: summarizeFiles(files),
    files,
  };
}

function runVitestCoverage(ws) {
  const wsDir = join(ROOT, ws.dir);
  const proc = spawnSync(
    "pnpm",
    ["--filter", ws.name, "exec", "vitest", "run", "--coverage"],
    {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (proc.status !== 0) {
    process.stderr.write(proc.stdout || "");
    process.stderr.write(proc.stderr || "");
    throw new Error(
      `Vitest coverage failed for ${ws.name} (exit ${proc.status})`,
    );
  }
  const summaryPath = join(wsDir, "coverage", "coverage-summary.json");
  if (!existsSync(summaryPath)) {
    throw new Error(`Missing Vitest coverage summary at ${summaryPath}`);
  }
  const raw = JSON.parse(readFileSync(summaryPath, "utf8"));
  const absPrefix = wsDir.replace(/\\/g, "/") + "/";
  const files = {};
  for (const [key, val] of Object.entries(raw)) {
    if (key === "total") continue;
    let rel = key.replace(/\\/g, "/");
    if (rel.startsWith(absPrefix)) rel = rel.slice(absPrefix.length);
    files[rel] = {
      lines: {
        total: val.lines.total,
        covered: val.lines.covered,
        pct: val.lines.pct,
      },
      branches: {
        total: val.branches.total,
        covered: val.branches.covered,
        pct: val.branches.pct,
      },
      functions: {
        total: val.functions.total,
        covered: val.functions.covered,
        pct: val.functions.pct,
      },
      statements: {
        total: val.statements.total,
        covered: val.statements.covered,
        pct: val.statements.pct,
      },
    };
  }
  return {
    workspace: ws.name,
    dir: ws.dir,
    runner: "vitest-istanbul",
    totals: summarizeFiles(files),
    files,
  };
}

function formatPct(metric) {
  if (!metric) return "N/A";
  return `${metric.pct.toFixed(2)}%`;
}

export function loadThresholds(path = THRESHOLDS_PATH) {
  if (!existsSync(path)) {
    throw new Error(`Coverage threshold configuration is missing: ${path}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `Coverage threshold configuration is malformed: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Coverage threshold configuration must be a JSON object");
  }
  if (
    !isPlainObject(parsed.workspaces) ||
    Object.keys(parsed.workspaces).length === 0
  ) {
    throw new Error(
      "Coverage threshold configuration workspaces must be a nonempty object",
    );
  }
  for (const [wsName, min] of Object.entries(parsed.workspaces)) {
    const ws = workspaceByName(wsName);
    if (!ws) {
      throw new Error(
        `Coverage threshold configuration has unknown workspace "${wsName}"`,
      );
    }
    validateThresholdMap(min, ws.runner, `workspace ${wsName}`);
  }
  for (const ws of WORKSPACES) {
    if (!parsed.workspaces[ws.name]) {
      throw new Error(
        `Coverage threshold configuration is missing workspace "${ws.name}"`,
      );
    }
  }
  if (
    parsed.highRiskModules !== undefined &&
    !Array.isArray(parsed.highRiskModules)
  ) {
    throw new Error(
      "Coverage threshold configuration highRiskModules must be an array",
    );
  }
  for (const [index, rule] of (parsed.highRiskModules ?? []).entries()) {
    const label = `highRiskModules[${index}]`;
    if (!isPlainObject(rule)) {
      throw new Error(`${label} must be an object`);
    }
    if (typeof rule.name !== "string" || rule.name.trim() === "") {
      throw new Error(`${label} must have a nonempty name`);
    }
    const ws = workspaceByName(rule.workspace);
    if (!ws) {
      throw new Error(`${label} has unknown workspace "${rule.workspace}"`);
    }
    if (!Array.isArray(rule.patterns) || rule.patterns.length === 0) {
      throw new Error(`${label} patterns must be a nonempty array`);
    }
    for (const pattern of rule.patterns) {
      if (typeof pattern !== "string" || pattern.trim() === "") {
        throw new Error(`${label} patterns must be nonempty strings`);
      }
    }
    validateThresholdMap(rule.min, ws.runner, `${label} min`);
  }
  return parsed;
}

export function validateCoverageResults(results, selectedWorkspaces) {
  const failures = [];
  const byName = new Map(results.map((r) => [r.workspace, r]));
  for (const ws of selectedWorkspaces) {
    const res = byName.get(ws.name);
    if (!res) {
      failures.push(
        `Selected workspace ${ws.name} produced no coverage result`,
      );
      continue;
    }
    if (!isPlainObject(res.files) || Object.keys(res.files).length === 0) {
      failures.push(`${ws.name} unexpectedly produced no coverage files`);
      continue;
    }
    for (const [file, stats] of Object.entries(res.files)) {
      if (!isPlainObject(stats)) {
        failures.push(
          `${ws.name} ${file} coverage entry is structurally invalid`,
        );
        continue;
      }
      for (const metric of requiredMetricsForRunner(ws.runner)) {
        const issue = metricIssue(
          stats[metric],
          `${ws.name} ${file} ${metric}`,
        );
        if (issue) failures.push(issue);
      }
      if (ws.runner !== "vitest" && stats.statements != null) {
        const issue = metricIssue(
          stats.statements,
          `${ws.name} ${file} statements`,
        );
        if (issue) failures.push(issue);
      }
    }
    for (const metric of requiredMetricsForRunner(ws.runner)) {
      const issue = metricIssue(res.totals?.[metric], `${ws.name} ${metric}`);
      if (issue) failures.push(issue);
    }
  }
  return failures;
}

export function evaluateGates(results, thresholds, selectedWorkspaces = []) {
  const failures = [];
  const byName = new Map(results.map((r) => [r.workspace, r]));
  const selectedNames = new Set(
    (selectedWorkspaces.length > 0
      ? selectedWorkspaces
      : results.map((r) => ({ name: r.workspace }))
    ).map((ws) => ws.name),
  );

  for (const wsName of selectedNames) {
    if (!thresholds.workspaces?.[wsName]) {
      failures.push(
        `Selected workspace ${wsName} has no applicable threshold definition`,
      );
    }
  }

  for (const [wsName, min] of Object.entries(thresholds.workspaces ?? {})) {
    if (!selectedNames.has(wsName)) continue;
    const res = byName.get(wsName);
    if (!res) {
      failures.push(
        `Configured workspace ${wsName} is missing from coverage results`,
      );
      continue;
    }
    for (const metric of METRICS) {
      if (min[metric] === undefined) continue;
      const actual = res.totals[metric];
      const issue = metricIssue(actual, `${wsName} ${metric}`);
      if (issue) {
        failures.push(issue);
        continue;
      }
      if (actual.pct < min[metric]) {
        failures.push(
          `${wsName} ${metric} coverage ${actual.pct.toFixed(2)}% < gate ${min[metric]}%`,
        );
      }
    }
  }

  for (const rule of thresholds.highRiskModules ?? []) {
    if (!selectedNames.has(rule.workspace)) continue;
    const res = byName.get(rule.workspace);
    if (!res) {
      failures.push(
        `High-risk rule "${rule.name}" workspace ${rule.workspace} is missing from coverage results`,
      );
      continue;
    }
    const matched = Object.entries(res.files ?? {}).filter(([file]) =>
      rule.patterns.some((p) => file.startsWith(p) || file === p),
    );
    if (matched.length === 0) {
      failures.push(
        `High-risk rule "${rule.name}" matched 0 files in ${rule.workspace} (patterns: ${rule.patterns.join(", ")})`,
      );
      continue;
    }
    const agg = summarizeFiles(Object.fromEntries(matched));
    for (const metric of METRICS) {
      if (rule.min[metric] === undefined) continue;
      const actual = agg[metric];
      const issue = metricIssue(actual, `High-risk [${rule.name}] ${metric}`);
      if (issue) {
        failures.push(issue);
        continue;
      }
      if (actual.pct < rule.min[metric]) {
        failures.push(
          `High-risk [${rule.name}] ${metric} coverage ${actual.pct.toFixed(2)}% < gate ${rule.min[metric]}%`,
        );
      }
    }
  }

  return failures;
}

function writeCoverageSummary(results, overall, failures) {
  const dest = process.env.GITHUB_STEP_SUMMARY;
  if (!dest) return;
  const lines = [
    "## Coverage",
    "",
    "| Workspace | Lines | Branches | Functions | Statements |",
    "| --- | ---: | ---: | ---: | ---: |",
  ];
  for (const result of results) {
    lines.push(
      `| ${result.workspace} | ${formatPct(result.totals.lines)} | ${formatPct(result.totals.branches)} | ${formatPct(result.totals.functions)} | ${formatPct(result.totals.statements)} |`,
    );
  }
  lines.push(
    `| TOTAL | ${formatPct(overall.lines)} | ${formatPct(overall.branches)} | ${formatPct(overall.functions)} | ${formatPct(overall.statements)} |`,
  );
  lines.push("");
  if (failures.length > 0) {
    lines.push("Coverage gate failures:");
    for (const failure of failures) lines.push(`- ${failure}`);
    lines.push("");
  }
  appendFileSync(dest, `${lines.join("\n")}\n`);
}

function defaultOutPath(opts) {
  if (opts.outExplicit) return opts.out;
  if (opts.group) return join(ROOT, "coverage", `summary-${opts.group}.json`);
  return opts.out;
}

export async function runCoverage(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  opts.out = defaultOutPath(opts);
  const selected = WORKSPACES.filter((ws) => {
    if (opts.workspaces.length > 0) return opts.workspaces.includes(ws.name);
    if (opts.group) return ws.group === opts.group;
    return true;
  });

  if (selected.length === 0) {
    console.error("No workspaces matched the selection.");
    process.exit(1);
  }

  const results = [];
  for (const ws of selected) {
    process.stdout.write(`Running coverage for ${ws.name} (${ws.runner})...\n`);
    const res =
      ws.runner === "node" ? runNodeCoverage(ws) : runVitestCoverage(ws);
    results.push(res);
  }

  const allFiles = {};
  for (const r of results) {
    for (const [f, stats] of Object.entries(r.files)) {
      allFiles[`${r.dir}/${f}`] = stats;
    }
  }
  const overall = summarizeFiles(allFiles);

  console.log("\nPoros Coverage Summary");
  console.log("=".repeat(96));
  console.log(
    `${"Workspace".padEnd(30)} ${"Runner".padEnd(16)} ${"Lines".padStart(10)} ${"Branches".padStart(10)} ${"Funcs".padStart(10)} ${"Stmts".padStart(10)}`,
  );
  console.log("-".repeat(96));
  for (const r of results) {
    console.log(
      `${r.workspace.padEnd(30)} ${r.runner.padEnd(16)} ${formatPct(r.totals.lines).padStart(10)} ${formatPct(r.totals.branches).padStart(10)} ${formatPct(r.totals.functions).padStart(10)} ${formatPct(r.totals.statements).padStart(10)}`,
    );
  }
  console.log("-".repeat(96));
  console.log(
    `${"TOTAL (selected)".padEnd(30)} ${"".padEnd(16)} ${formatPct(overall.lines).padStart(10)} ${formatPct(overall.branches).padStart(10)} ${formatPct(overall.functions).padStart(10)} ${formatPct(overall.statements).padStart(10)}`,
  );
  console.log("=".repeat(96));

  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(
    opts.out,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        overall,
        workspaces: results,
      },
      null,
      2,
    ),
  );
  console.log(`Coverage report written to ${opts.out}`);

  const resultFailures = validateCoverageResults(results, selected);
  let gateFailures = [];
  if (!opts.reportOnly) {
    const thresholds = loadThresholds(
      process.env.COVERAGE_THRESHOLDS_PATH || THRESHOLDS_PATH,
    );
    gateFailures = evaluateGates(results, thresholds, selected);
  }
  const failures = [...resultFailures, ...gateFailures];
  writeCoverageSummary(results, overall, failures);
  if (failures.length > 0) {
    console.error("\nCoverage quality gate failed:");
    for (const msg of failures) console.error(`  - ${msg}`);
    process.exit(1);
  }
  if (!opts.reportOnly) {
    console.log("\nAll coverage quality gates passed.");
  }
}

const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) {
  await runCoverage();
}
