#!/usr/bin/env node
/**
 * Unified code coverage runner and quality gate for Poros.
 *
 * - Node.js Test Runner workspaces (8): Node 22 native `--experimental-test-coverage`
 *   with LCOV output (Line, Branch, Function).
 * - Cloudflare Workers Vitest workspaces (2): `@vitest/coverage-istanbul`
 *   (Line, Branch, Function, Statement).
 *
 * Usage:
 *   node scripts/coverage.mjs [--report-only] [--workspace <name>] [--group <group>] [--out <path>]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const THRESHOLDS_PATH = join(ROOT, "scripts", "coverage-thresholds.json");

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
    name: "poros-mcp",
    dir: "apps/mcp",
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
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--report-only") opts.reportOnly = true;
    else if (arg === "--workspace" && argv[i + 1])
      opts.workspaces.push(argv[++i]);
    else if (arg === "--group" && argv[i + 1]) opts.group = argv[++i];
    else if (arg === "--out" && argv[i + 1])
      opts.out = resolve(ROOT, argv[++i]);
  }
  return opts;
}

function pct(covered, total) {
  if (total === 0) return 100;
  return Number(((covered / total) * 100).toFixed(2));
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

function evaluateGates(results, thresholds) {
  const failures = [];
  const byName = new Map(results.map((r) => [r.workspace, r]));

  for (const [wsName, min] of Object.entries(thresholds.workspaces ?? {})) {
    const res = byName.get(wsName);
    if (!res) continue;
    for (const metric of ["lines", "branches", "functions", "statements"]) {
      if (min[metric] === undefined) continue;
      const actual = res.totals[metric];
      if (!actual) continue;
      if (actual.pct < min[metric]) {
        failures.push(
          `${wsName} ${metric} coverage ${actual.pct.toFixed(2)}% < gate ${min[metric]}%`,
        );
      }
    }
  }

  for (const rule of thresholds.highRiskModules ?? []) {
    const res = byName.get(rule.workspace);
    if (!res) continue;
    const matched = Object.entries(res.files).filter(([file]) =>
      rule.patterns.some((p) => file.startsWith(p) || file === p),
    );
    if (matched.length === 0) {
      failures.push(
        `High-risk rule "${rule.name}" matched 0 files in ${rule.workspace} (patterns: ${rule.patterns.join(", ")})`,
      );
      continue;
    }
    const agg = summarizeFiles(Object.fromEntries(matched));
    for (const metric of ["lines", "branches", "functions", "statements"]) {
      if (rule.min[metric] === undefined) continue;
      const actual = agg[metric];
      if (!actual) continue;
      if (actual.pct < rule.min[metric]) {
        failures.push(
          `High-risk [${rule.name}] ${metric} coverage ${actual.pct.toFixed(2)}% < gate ${rule.min[metric]}%`,
        );
      }
    }
  }

  return failures;
}

const opts = parseArgs(process.argv.slice(2));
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

if (!opts.reportOnly && existsSync(THRESHOLDS_PATH)) {
  const thresholds = JSON.parse(readFileSync(THRESHOLDS_PATH, "utf8"));
  const failures = evaluateGates(results, thresholds);
  if (failures.length > 0) {
    console.error("\nCoverage quality gate failed:");
    for (const msg of failures) console.error(`  - ${msg}`);
    process.exit(1);
  }
  console.log("\nAll coverage quality gates passed.");
}
