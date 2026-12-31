#!/usr/bin/env node
/**
 * Static Analysis & Code Complexity Analyzer for Poros.
 *
 * Parses all Poros production TypeScript files with `oxc-parser` and runs
 * Oxlint's quality rules (`.oxlintrc.quality.json`) to measure:
 * - Cyclomatic complexity per function
 * - Cognitive complexity per function (Sonar-style nesting-weighted)
 * - Function length, file length, nesting depth, parameter count
 * - Module coupling (fan-in / fan-out) & circular dependencies (Tarjan SCC)
 * - Unused internal exports
 * - Code duplication (normalized block fingerprinting)
 *
 * Distinguishes declarative schema/config/style/mapping files from algorithmic
 * modules, and enforces strict quality budgets on refactored core modules plus
 * zero circular dependencies across the repository.
 *
 * Usage:
 *   node scripts/analyze-quality.mjs [--check] [--json] [--out <path>]
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PRODUCTION_SRC_DIRS = [
  "packages/core/src",
  "packages/providers/src",
  "packages/llm/src",
  "packages/logger/src",
  "packages/gateway-contracts/src",
  "packages/gateway-client/src",
  "packages/agent-runtime/src",
  "packages/mcp-server/src",
  "apps/cli/src",
  "apps/mcp-local/src",
  "apps/gateway/src",
  "apps/mcp-worker/src",
];

// Files whose length/structure comes predominantly from declarative Zod schemas,
// static data mappings, OpenAPI specs, or CSS templates rather than deep control flow.
const DECLARATIVE_FILE_PATTERNS = [
  /\/schemas\.ts$/,
  /\/openapi\.ts$/,
  /\/styles\.ts$/,
  /\/catalog\.ts$/,
  /\/profiles\.ts$/,
  /\/request\.ts$/,
  /\/result\.ts$/,
];

// Refactored v0.5.0 core modules held to strict targets to prevent new debt.
const STRICT_CORE_PREFIXES = [
  "packages/core/src/engine/",
  "packages/core/src/scheduler/",
  "packages/core/src/processing/",
  "packages/core/src/verification/",
  "packages/core/src/expansion/",
];

const RECOMMENDED_TARGETS = {
  cyclomatic: 15,
  cognitive: 15,
  functionLines: 80,
  fileLines: 400,
  maxDepth: 4,
  maxParams: 5,
};

const REPO_CEILINGS = {
  oxlintWarnings: 80,
  duplicateBlocks: 15,
  unusedInternalExports: 10,
  maxCyclomatic: 30,
  maxCognitive: 40,
  largestFunctionLines: 150,
  largestFileLines: 400,
};

// Measured ratchets for remaining non-refactored legacy functions exceeding 15/15/80.
// Any regression above these values or any new violation anywhere in production src fails CI.
const LEGACY_FUNCTION_RATCHETS = {
  "packages/providers/src/jobpostings.ts#mapJobPostingsRow": { cyclomatic: 16 },
  "packages/gateway-contracts/src/delegation.ts#verifyDelegation": { cyclomatic: 21 },
  "packages/gateway-contracts/src/errors.ts#gatewayErrorHttpStatus": { cyclomatic: 19 },
  "packages/gateway-contracts/src/errors.ts#mapGatewayErrorToSearchError": { cyclomatic: 22 },
  "packages/agent-runtime/src/capabilities-builder.ts#buildCapabilitiesResult": { lines: 113 },
  "packages/agent-runtime/src/capabilities-builder.ts#throwIfFatalSearchIssue": { cognitive: 20 },
  "packages/agent-runtime/src/catalog-builder.ts#buildGatewayProviderEntry": { cyclomatic: 17, cognitive: 21 },
  "packages/agent-runtime/src/config.ts#resolveExecutionConfig": { cyclomatic: 20, cognitive: 22 },
  "packages/agent-runtime/src/gateway-planner.ts#checkGatewayLimits": { cyclomatic: 16, cognitive: 24 },
  "packages/agent-runtime/src/lifecycle.ts#createRequestLifecycle": { cyclomatic: 16, cognitive: 19 },
  "packages/agent-runtime/src/operation-context.ts#createOperationContext": { lines: 90 },
  "packages/agent-runtime/src/profile-selection.ts#resolveExecutionProfile": { lines: 99, cyclomatic: 17, cognitive: 18 },
  "packages/agent-runtime/src/response-budget.ts#fitSearchResultToByteLimit": { lines: 90 },
  "packages/agent-runtime/src/search-plan.ts#createSearchPlan": { lines: 116 },
  "packages/agent-runtime/src/search-plan.ts#resolveGatewayValidationState": { lines: 115 },
  "apps/gateway/src/http-error.ts#jsonGatewayError": { cyclomatic: 16 },
  "apps/gateway/src/middleware/request-context.ts#createRequestContextMiddleware": { lines: 92 },
  "apps/gateway/src/middleware/request-context.ts#handleRequestContext": { lines: 90, cyclomatic: 16, cognitive: 19 },
  "apps/gateway/src/routes/capabilities.ts#createCapabilitiesRoute": { lines: 107 },
  "apps/gateway/src/routes/capabilities.ts#handleCapabilitiesGet": { lines: 101, cyclomatic: 18, cognitive: 20 },
  "apps/mcp-worker/src/config.ts#loadMcpWorkerConfig": { lines: 93, cyclomatic: 29, cognitive: 24 },
  "apps/mcp-worker/src/ui/consent.ts#consentDocument": { lines: 91 },
  "apps/mcp-worker/src/ui/error.ts#oauthUiErrorFromAuthFailure": { cyclomatic: 17 },
};

function parseArgs(argv) {
  const opts = { check: false, json: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--out" && argv[i + 1])
      opts.out = resolve(ROOT, argv[++i]);
  }
  return opts;
}

function collectTsFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function isFunctionNode(node) {
  return (
    node &&
    (node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression")
  );
}

function getFunctionName(node, parent) {
  if (node.id?.name) return node.id.name;
  if (
    parent?.type === "VariableDeclarator" &&
    parent.id?.type === "Identifier"
  ) {
    return parent.id.name;
  }
  if (parent?.type === "MethodDefinition" && parent.key) {
    return parent.key.name ?? parent.key.value ?? "<method>";
  }
  if (parent?.type === "Property" && parent.key) {
    return parent.key.name ?? parent.key.value ?? "<prop>";
  }
  if (
    parent?.type === "AssignmentExpression" &&
    parent.left?.type === "Identifier"
  ) {
    return parent.left.name;
  }
  return "<anonymous>";
}

function countParams(node) {
  if (!Array.isArray(node.params)) return 0;
  return node.params.filter((p) => p?.name !== "this").length;
}

function analyzeFunctionBody(fnNode, fnName) {
  let cyclomatic = 1;
  let cognitive = 0;
  let maxDepth = 0;

  function visit(node, depth, parent, isElseIf = false) {
    if (!node || typeof node !== "object") return;
    if (node !== fnNode && isFunctionNode(node)) {
      // Nested arrow/function callbacks increase cognitive nesting for their inner control flow,
      // but cyclomatic complexity is computed per-function (consistent with ESLint/Oxlint).
      return;
    }

    switch (node.type) {
      case "IfStatement": {
        cyclomatic += 1;
        if (isElseIf) {
          cognitive += 1;
        } else {
          cognitive += 1 + depth;
        }
        const nextDepth = isElseIf ? depth : depth + 1;
        if (nextDepth > maxDepth) maxDepth = nextDepth;
        visit(node.test, nextDepth, node);
        visit(node.consequent, nextDepth, node);
        if (node.alternate) {
          if (node.alternate.type === "IfStatement") {
            visit(node.alternate, depth, node, true);
          } else {
            cognitive += 1;
            visit(node.alternate, nextDepth, node);
          }
        }
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "WhileStatement":
      case "DoWhileStatement": {
        cyclomatic += 1;
        cognitive += 1 + depth;
        const nextDepth = depth + 1;
        if (nextDepth > maxDepth) maxDepth = nextDepth;
        for (const [k, v] of Object.entries(node)) {
          if (k === "type" || k === "start" || k === "end") continue;
          visitChild(v, nextDepth, node);
        }
        return;
      }
      case "SwitchStatement": {
        cognitive += 1 + depth;
        const nextDepth = depth + 1;
        if (nextDepth > maxDepth) maxDepth = nextDepth;
        visit(node.discriminant, nextDepth, node);
        for (const c of node.cases ?? []) {
          if (c.test) cyclomatic += 1;
          for (const stmt of c.consequent ?? []) {
            visit(stmt, nextDepth, c);
          }
        }
        return;
      }
      case "CatchClause": {
        cyclomatic += 1;
        cognitive += 1 + depth;
        const nextDepth = depth + 1;
        if (nextDepth > maxDepth) maxDepth = nextDepth;
        visit(node.body, nextDepth, node);
        return;
      }
      case "ConditionalExpression": {
        cyclomatic += 1;
        cognitive += 1 + depth;
        const nextDepth = depth + 1;
        if (nextDepth > maxDepth) maxDepth = nextDepth;
        visit(node.test, nextDepth, node);
        visit(node.consequent, nextDepth, node);
        visit(node.alternate, nextDepth, node);
        return;
      }
      case "LogicalExpression": {
        if (
          node.operator === "&&" ||
          node.operator === "||" ||
          node.operator === "??"
        ) {
          cyclomatic += 1;
          if (
            parent?.type !== "LogicalExpression" ||
            parent.operator !== node.operator
          ) {
            cognitive += 1;
          }
        }
        visit(node.left, depth, node);
        visit(node.right, depth, node);
        return;
      }
      case "AssignmentExpression": {
        if (["&&=", "||=", "??="].includes(node.operator)) {
          cyclomatic += 1;
          cognitive += 1;
        }
        break;
      }
      case "BreakStatement":
      case "ContinueStatement": {
        if (node.label) cognitive += 1;
        break;
      }
      case "CallExpression": {
        if (
          fnName &&
          fnName !== "<anonymous>" &&
          node.callee?.type === "Identifier" &&
          node.callee.name === fnName
        ) {
          cognitive += 1;
        }
        break;
      }
      default:
        break;
    }

    for (const [k, v] of Object.entries(node)) {
      if (k === "type" || k === "start" || k === "end" || k === "loc") continue;
      visitChild(v, depth, node);
    }
  }

  function visitChild(val, depth, parent) {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) visit(item, depth, parent);
    } else if (typeof val === "object" && typeof val.type === "string") {
      visit(val, depth, parent);
    }
  }

  visit(fnNode.body, 0, fnNode);
  return { cyclomatic, cognitive, maxDepth };
}

function resolveRelativeTsImport(fromFile, specifier) {
  if (!specifier || !specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.mjs$/, ".ts"),
    `${base}.ts`,
    join(base, "index.ts"),
  ];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

function findCircularDependencies(graph) {
  let index = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const cycles = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of graph.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1) {
        cycles.push(scc.sort());
      } else if ((graph.get(v) ?? new Set()).has(v)) {
        cycles.push([v]);
      }
    }
  }

  for (const node of graph.keys()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles;
}

function detectCodeDuplication(fileEntries, windowLines = 12) {
  const seen = new Map();
  const duplicates = [];
  const reported = new Set();

  for (const entry of fileEntries) {
    if (entry.isDeclarative) continue;
    const normalizedLines = entry.raw
      .split(/\r?\n/)
      .map((line, idx) => ({
        lineNo: idx + 1,
        text: line
          .replace(/\/\/.*$/, "")
          .replace(/\s+/g, " ")
          .trim(),
      }))
      .filter(
        (l) =>
          l.text.length > 0 &&
          !l.text.startsWith("import ") &&
          !l.text.startsWith("export type ") &&
          !l.text.startsWith("*") &&
          !l.text.startsWith("/*"),
      );

    for (let i = 0; i + windowLines <= normalizedLines.length; i++) {
      const slice = normalizedLines.slice(i, i + windowLines);
      const block = slice.map((l) => l.text).join("\n");
      if (block.length < 240) continue;
      const startLine = slice[0].lineNo;
      const endLine = slice[slice.length - 1].lineNo;
      const loc = { file: entry.relPath, startLine, endLine };
      const prev = seen.get(block);
      if (prev) {
        if (
          prev.file === loc.file &&
          Math.abs(prev.startLine - loc.startLine) < windowLines
        ) {
          continue;
        }
        const pairKey = `${prev.file}:${Math.floor(prev.startLine / windowLines)}::${loc.file}:${Math.floor(loc.startLine / windowLines)}`;
        if (!reported.has(pairKey)) {
          reported.add(pairKey);
          duplicates.push({ first: prev, second: loc, lines: windowLines });
        }
      } else {
        seen.set(block, loc);
      }
    }
  }
  return duplicates;
}

function runOxlintQuality() {
  const proc = spawnSync(
    "pnpm",
    [
      "exec",
      "oxlint",
      "-c",
      ".oxlintrc.quality.json",
      "--format",
      "json",
      ...PRODUCTION_SRC_DIRS,
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  const raw = (proc.stdout || "").trim();
  let diagnostics = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      diagnostics = Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [];
    } catch {
      diagnostics = [];
    }
  }
  const errors = diagnostics.filter((d) => d.severity === "error");
  const warnings = diagnostics.filter((d) => d.severity === "warning");
  return { exitCode: proc.status, errors, warnings };
}

function analyzeFile(absPath) {
  const relPath = relative(ROOT, absPath).replace(/\\/g, "/");
  const raw = readFileSync(absPath, "utf8");
  const totalLines = raw.split(/\r?\n/).length;
  const lineStarts = buildLineStarts(raw);
  const isDeclarative = DECLARATIVE_FILE_PATTERNS.some((re) =>
    re.test(relPath),
  );
  const parsed = parseSync(absPath, raw, { sourceType: "module" });

  const functions = [];
  const imports = [];
  const runtimeImports = [];
  const exports = [];
  const importedNamesByTarget = new Map();

  function walk(node, parent) {
    if (!node || typeof node !== "object") return;

    if (node.type === "ImportDeclaration" && node.source?.value) {
      const target = resolveRelativeTsImport(absPath, node.source.value);
      if (target) {
        const targetRel = relative(ROOT, target).replace(/\\/g, "/");
        imports.push(targetRel);
        const isTypeOnlyDecl =
          node.importKind === "type" ||
          (Array.isArray(node.specifiers) &&
            node.specifiers.length > 0 &&
            node.specifiers.every((s) => s.importKind === "type"));
        if (!isTypeOnlyDecl) {
          runtimeImports.push(targetRel);
        }
        const set = importedNamesByTarget.get(targetRel) ?? new Set();
        for (const spec of node.specifiers ?? []) {
          if (spec.type === "ImportSpecifier" && spec.imported?.name) {
            set.add(spec.imported.name);
          } else if (spec.type === "ImportNamespaceSpecifier") {
            set.add("*");
          } else if (spec.type === "ImportDefaultSpecifier") {
            set.add("default");
          }
        }
        importedNamesByTarget.set(targetRel, set);
      }
    } else if (
      (node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration") &&
      node.source?.value
    ) {
      const target = resolveRelativeTsImport(absPath, node.source.value);
      if (target) {
        const targetRel = relative(ROOT, target).replace(/\\/g, "/");
        imports.push(targetRel);
        const isTypeOnlyExport =
          node.exportKind === "type" ||
          (Array.isArray(node.specifiers) &&
            node.specifiers.length > 0 &&
            node.specifiers.every((s) => s.exportKind === "type"));
        if (!isTypeOnlyExport) {
          runtimeImports.push(targetRel);
        }
        const set = importedNamesByTarget.get(targetRel) ?? new Set();
        if (node.type === "ExportAllDeclaration") {
          set.add("*");
        } else {
          for (const spec of node.specifiers ?? []) {
            if (spec.local?.name) set.add(spec.local.name);
          }
        }
        importedNamesByTarget.set(targetRel, set);
      }
    }

    if (node.type === "ExportNamedDeclaration" && !node.source) {
      if (node.declaration) {
        if (node.declaration.id?.name) {
          exports.push({
            name: node.declaration.id.name,
            kind: node.declaration.type,
            line: offsetToLine(lineStarts, node.start ?? 0),
          });
        } else if (Array.isArray(node.declaration.declarations)) {
          for (const decl of node.declaration.declarations) {
            if (decl.id?.name) {
              exports.push({
                name: decl.id.name,
                kind: "VariableDeclaration",
                line: offsetToLine(lineStarts, decl.start ?? 0),
              });
            }
          }
        }
      }
      for (const spec of node.specifiers ?? []) {
        if (spec.exported?.name) {
          exports.push({
            name: spec.exported.name,
            kind: "ExportSpecifier",
            line: offsetToLine(lineStarts, spec.start ?? 0),
          });
        }
      }
    }

    if (isFunctionNode(node) && node.body) {
      const name = getFunctionName(node, parent);
      const startLine = offsetToLine(lineStarts, node.start ?? 0);
      const endLine = offsetToLine(lineStarts, node.end ?? node.start ?? 0);
      const lines = Math.max(1, endLine - startLine + 1);
      const params = countParams(node);
      const { cyclomatic, cognitive, maxDepth } = analyzeFunctionBody(
        node,
        name,
      );
      functions.push({
        file: relPath,
        name,
        startLine,
        endLine,
        lines,
        params,
        cyclomatic,
        cognitive,
        maxDepth,
        isDeclarative,
      });
    }

    for (const [k, v] of Object.entries(node)) {
      if (k === "type" || k === "start" || k === "end" || k === "loc") continue;
      if (Array.isArray(v)) {
        for (const item of v) walk(item, node);
      } else if (v && typeof v === "object" && typeof v.type === "string") {
        walk(v, node);
      }
    }
  }

  walk(parsed.program, null);

  return {
    relPath,
    raw,
    totalLines,
    isDeclarative,
    functions,
    imports: [...new Set(imports)],
    runtimeImports: [...new Set(runtimeImports)],
    exports,
    importedNamesByTarget,
  };
}

const opts = parseArgs(process.argv.slice(2));
const absFiles = PRODUCTION_SRC_DIRS.flatMap((dir) =>
  collectTsFiles(join(ROOT, dir)),
);
const fileEntries = absFiles.map(analyzeFile);

// Build dependency graphs & coupling metrics
const runtimeGraph = new Map();
const fullGraph = new Map();
const fanIn = new Map();
const referencedExports = new Map();
for (const entry of fileEntries) {
  runtimeGraph.set(entry.relPath, new Set(entry.runtimeImports));
  fullGraph.set(entry.relPath, new Set(entry.imports));
  if (!fanIn.has(entry.relPath)) fanIn.set(entry.relPath, 0);
}
for (const entry of fileEntries) {
  for (const dep of entry.imports) {
    fanIn.set(dep, (fanIn.get(dep) ?? 0) + 1);
  }
  for (const [target, names] of entry.importedNamesByTarget.entries()) {
    const existing = referencedExports.get(target) ?? new Set();
    for (const n of names) existing.add(n);
    referencedExports.set(target, existing);
  }
}

const circularDependencies = findCircularDependencies(runtimeGraph);
const typeOnlyCycles = findCircularDependencies(fullGraph);
const allFunctions = fileEntries.flatMap((f) => f.functions);
const algorithmicFunctions = allFunctions.filter((f) => !f.isDeclarative);

const maxCyclomaticFn = [...algorithmicFunctions].sort(
  (a, b) => b.cyclomatic - a.cyclomatic,
)[0];
const maxCognitiveFn = [...algorithmicFunctions].sort(
  (a, b) => b.cognitive - a.cognitive,
)[0];
const largestFn = [...algorithmicFunctions].sort(
  (a, b) => b.lines - a.lines,
)[0];
const largestFile = [...fileEntries]
  .filter((f) => !f.isDeclarative)
  .sort((a, b) => b.totalLines - a.totalLines)[0];

// Core-specific stats for Before/After comparison
const coreFiles = fileEntries.filter((f) =>
  f.relPath.startsWith("packages/core/src/"),
);
const coreFunctions = coreFiles
  .flatMap((f) => f.functions)
  .filter((f) => !f.isDeclarative);
const coreMaxCyclomatic = [...coreFunctions].sort(
  (a, b) => b.cyclomatic - a.cyclomatic,
)[0];
const coreMaxCognitive = [...coreFunctions].sort(
  (a, b) => b.cognitive - a.cognitive,
)[0];
const coreLargestFn = [...coreFunctions].sort((a, b) => b.lines - a.lines)[0];

// Unused internal exports (excluding package index.ts, entrypoints index/cli/stdio/app/server)
const ENTRYPOINT_SUFFIXES = [
  "/src/index.ts",
  "/src/cli.ts",
  "/src/server.ts",
  "/src/stdio.ts",
  "/src/app.ts",
  "/src/engine.ts",
  "/src/processing.ts",
];
const unusedInternalExports = [];
for (const entry of fileEntries) {
  if (ENTRYPOINT_SUFFIXES.some((s) => entry.relPath.endsWith(s))) continue;
  const refs = referencedExports.get(entry.relPath) ?? new Set();
  if (refs.has("*")) continue;
  for (const exp of entry.exports) {
    if (
      exp.kind === "TSTypeAliasDeclaration" ||
      exp.kind === "TSInterfaceDeclaration"
    ) {
      continue;
    }
    if (!refs.has(exp.name)) {
      unusedInternalExports.push({
        file: entry.relPath,
        name: exp.name,
        line: exp.line,
      });
    }
  }
}

const duplicates = detectCodeDuplication(fileEntries);
const oxlint = runOxlintQuality();

// Strict gate enforcement on refactored core modules & global invariants
const gateFailures = [];
if (circularDependencies.length > 0) {
  gateFailures.push(
    `Circular dependencies detected (${circularDependencies.length}): ${circularDependencies.map((c) => c.join(" <-> ")).join("; ")}`,
  );
}
if (oxlint.errors.length > 0) {
  gateFailures.push(
    `Oxlint quality/security errors (${oxlint.errors.length}): ${oxlint.errors
      .slice(0, 5)
      .map((e) => `${e.filename}:${e.code} ${e.message}`)
      .join("; ")}`,
  );
}

if (oxlint.warnings.length > REPO_CEILINGS.oxlintWarnings) {
  gateFailures.push(
    `Oxlint quality warnings ${oxlint.warnings.length} > ceiling ${REPO_CEILINGS.oxlintWarnings}`,
  );
}
if (duplicates.length > REPO_CEILINGS.duplicateBlocks) {
  gateFailures.push(
    `Duplicate blocks ${duplicates.length} > ceiling ${REPO_CEILINGS.duplicateBlocks}`,
  );
}
if (unusedInternalExports.length > REPO_CEILINGS.unusedInternalExports) {
  gateFailures.push(
    `Unused internal exports ${unusedInternalExports.length} > ceiling ${REPO_CEILINGS.unusedInternalExports}`,
  );
}
if (
  maxCyclomaticFn &&
  maxCyclomaticFn.cyclomatic > REPO_CEILINGS.maxCyclomatic
) {
  gateFailures.push(
    `Repo max cyclomatic ${maxCyclomaticFn.cyclomatic} > ceiling ${REPO_CEILINGS.maxCyclomatic} (${maxCyclomaticFn.file}:${maxCyclomaticFn.startLine} ${maxCyclomaticFn.name})`,
  );
}
if (maxCognitiveFn && maxCognitiveFn.cognitive > REPO_CEILINGS.maxCognitive) {
  gateFailures.push(
    `Repo max cognitive ${maxCognitiveFn.cognitive} > ceiling ${REPO_CEILINGS.maxCognitive} (${maxCognitiveFn.file}:${maxCognitiveFn.startLine} ${maxCognitiveFn.name})`,
  );
}
if (largestFn && largestFn.lines > REPO_CEILINGS.largestFunctionLines) {
  gateFailures.push(
    `Repo largest function ${largestFn.lines} lines > ceiling ${REPO_CEILINGS.largestFunctionLines} (${largestFn.file}:${largestFn.startLine} ${largestFn.name})`,
  );
}
if (largestFile && largestFile.totalLines > REPO_CEILINGS.largestFileLines) {
  gateFailures.push(
    `Repo largest algorithmic file ${largestFile.totalLines} lines > ceiling ${REPO_CEILINGS.largestFileLines} (${largestFile.relPath})`,
  );
}

for (const entry of fileEntries) {
  if (entry.isDeclarative) continue;
  const isStrictCore = STRICT_CORE_PREFIXES.some((p) =>
    entry.relPath.startsWith(p),
  );
  if (entry.totalLines > RECOMMENDED_TARGETS.fileLines) {
    gateFailures.push(
      `Algorithmic file exceeds ${RECOMMENDED_TARGETS.fileLines} lines: ${entry.relPath} (${entry.totalLines} lines)`,
    );
  }
  for (const fn of entry.functions) {
    const ratchet = isStrictCore
      ? undefined
      : LEGACY_FUNCTION_RATCHETS[`${fn.file}#${fn.name}`];
    const maxCyc = ratchet?.cyclomatic ?? RECOMMENDED_TARGETS.cyclomatic;
    const maxCog = ratchet?.cognitive ?? RECOMMENDED_TARGETS.cognitive;
    const maxLines = ratchet?.lines ?? RECOMMENDED_TARGETS.functionLines;
    const maxDepth = ratchet?.maxDepth ?? RECOMMENDED_TARGETS.maxDepth;
    const maxParams = ratchet?.params ?? RECOMMENDED_TARGETS.maxParams;
    if (fn.cyclomatic > maxCyc) {
      gateFailures.push(
        `Function cyclomatic complexity > ${maxCyc}: ${fn.file}:${fn.startLine} ${fn.name} (${fn.cyclomatic})`,
      );
    }
    if (fn.cognitive > maxCog) {
      gateFailures.push(
        `Function cognitive complexity > ${maxCog}: ${fn.file}:${fn.startLine} ${fn.name} (${fn.cognitive})`,
      );
    }
    if (fn.lines > maxLines) {
      gateFailures.push(
        `Function length > ${maxLines} lines: ${fn.file}:${fn.startLine} ${fn.name} (${fn.lines} lines)`,
      );
    }
    if (fn.maxDepth > maxDepth) {
      gateFailures.push(
        `Function nesting depth > ${maxDepth}: ${fn.file}:${fn.startLine} ${fn.name} (${fn.maxDepth})`,
      );
    }
    if (fn.params > maxParams) {
      gateFailures.push(
        `Function parameter count > ${maxParams}: ${fn.file}:${fn.startLine} ${fn.name} (${fn.params})`,
      );
    }
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  summary: {
    filesAnalyzed: fileEntries.length,
    functionsAnalyzed: allFunctions.length,
    circularDependencies: circularDependencies.length,
    typeOnlyCycles: typeOnlyCycles.length,
    oxlintErrors: oxlint.errors.length,
    oxlintWarnings: oxlint.warnings.length,
    duplicateBlocks: duplicates.length,
    unusedInternalExports: unusedInternalExports.length,
    overallMaxCyclomatic: maxCyclomaticFn ?? null,
    overallMaxCognitive: maxCognitiveFn ?? null,
    overallLargestFunction: largestFn ?? null,
    overallLargestFile: largestFile
      ? { file: largestFile.relPath, lines: largestFile.totalLines }
      : null,
    coreMaxCyclomatic: coreMaxCyclomatic ?? null,
    coreMaxCognitive: coreMaxCognitive ?? null,
    coreLargestFunction: coreLargestFn ?? null,
  },
  topComplexFunctions: [...algorithmicFunctions]
    .sort((a, b) => b.cognitive - a.cognitive || b.cyclomatic - a.cyclomatic)
    .slice(0, 20),
  largeFiles: [...fileEntries]
    .filter((f) => f.totalLines > RECOMMENDED_TARGETS.fileLines)
    .sort((a, b) => b.totalLines - a.totalLines)
    .map((f) => ({
      file: f.relPath,
      lines: f.totalLines,
      isDeclarative: f.isDeclarative,
      fanIn: fanIn.get(f.relPath) ?? 0,
      fanOut: f.imports.length,
    })),
  circularDependencies,
  typeOnlyCycles,
  unusedInternalExports,
  duplicates: duplicates.slice(0, 20),
  gateFailures,
};

if (opts.out) {
  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, JSON.stringify(report, null, 2));
}

if (opts.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("\nPoros Static Quality & Complexity Report");
  console.log("=".repeat(88));
  console.log(`Files analyzed            : ${report.summary.filesAnalyzed}`);
  console.log(
    `Functions analyzed        : ${report.summary.functionsAnalyzed}`,
  );
  console.log(
    `Circular dependencies     : ${report.summary.circularDependencies}`,
  );
  console.log(`Oxlint quality errors     : ${report.summary.oxlintErrors}`);
  console.log(`Oxlint quality warnings   : ${report.summary.oxlintWarnings}`);
  console.log(`Duplicate blocks (>=12 ln): ${report.summary.duplicateBlocks}`);
  console.log(
    `Unused internal exports   : ${report.summary.unusedInternalExports}`,
  );
  if (coreMaxCyclomatic) {
    console.log(
      `Core max cyclomatic       : ${coreMaxCyclomatic.cyclomatic} (${coreMaxCyclomatic.file}:${coreMaxCyclomatic.startLine} ${coreMaxCyclomatic.name})`,
    );
  }
  if (coreMaxCognitive) {
    console.log(
      `Core max cognitive        : ${coreMaxCognitive.cognitive} (${coreMaxCognitive.file}:${coreMaxCognitive.startLine} ${coreMaxCognitive.name})`,
    );
  }
  if (coreLargestFn) {
    console.log(
      `Core largest function     : ${coreLargestFn.lines} lines (${coreLargestFn.file}:${coreLargestFn.startLine} ${coreLargestFn.name})`,
    );
  }
  if (maxCyclomaticFn) {
    console.log(
      `Repo max cyclomatic       : ${maxCyclomaticFn.cyclomatic} (${maxCyclomaticFn.file}:${maxCyclomaticFn.startLine} ${maxCyclomaticFn.name})`,
    );
  }
  if (maxCognitiveFn) {
    console.log(
      `Repo max cognitive        : ${maxCognitiveFn.cognitive} (${maxCognitiveFn.file}:${maxCognitiveFn.startLine} ${maxCognitiveFn.name})`,
    );
  }
  if (largestFn) {
    console.log(
      `Repo largest function     : ${largestFn.lines} lines (${largestFn.file}:${largestFn.startLine} ${largestFn.name})`,
    );
  }
  console.log(
    "\nTop 10 Most Complex Algorithmic Functions (by Cognitive / Cyclomatic):",
  );
  console.log("-".repeat(88));
  for (const fn of report.topComplexFunctions.slice(0, 10)) {
    console.log(
      `  cog=${String(fn.cognitive).padStart(3)} cyc=${String(fn.cyclomatic).padStart(3)} lines=${String(fn.lines).padStart(3)} depth=${fn.maxDepth} params=${fn.params}  ${fn.file}:${fn.startLine} ${fn.name}`,
    );
  }
  console.log("=".repeat(88));
}

if (opts.check && gateFailures.length > 0) {
  console.error("\nStatic quality gate failed:");
  for (const msg of gateFailures) console.error(`  - ${msg}`);
  process.exit(1);
}
