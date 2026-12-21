#!/usr/bin/env node
/**
 * Classify changed files into CI validation groups.
 *
 * Pull requests use the merge-base of the PR base and head. Missing or
 * ambiguous comparison data falls back to full validation.
 *
 * Usage:
 *   node scripts/detect-affected.mjs [--base <sha>] [--head <sha>] [--files <path>...]
 *   node scripts/detect-affected.mjs --full --reason "main branch"
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const JOBS = ["search", "gateway", "mcp", "web", "quality", "lockfile"];

const FULL_JOBS = Object.fromEntries(JOBS.map((job) => [job, true]));

function emptyJobs() {
  return Object.fromEntries(JOBS.map((job) => [job, false]));
}

function enable(jobs, ...names) {
  for (const name of names) jobs[name] = true;
}

function normalizePath(file) {
  return String(file || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

function isSkillsMarkdown(file) {
  return /(^|\/)skills\/.+\.md$/i.test(file) || file === "skills-lock.json";
}

function isDocumentation(file) {
  if (isSkillsMarkdown(file)) return true;
  if (
    file === "README.md" ||
    file === "README.zh-CN.md" ||
    file === "CHANGELOG.md" ||
    file === "LICENSE" ||
    file === "CODE_OF_CONDUCT.md" ||
    file === "AGENTS.md"
  ) {
    return true;
  }
  if (file.startsWith("docs/") && file.endsWith(".md")) return true;
  if (
    /^(apps|packages)\/[^/]+\/(README|AGENTS|BRAND-ASSETS)\.md$/i.test(file)
  ) {
    return true;
  }
  return false;
}

function isLockfileInput(file) {
  return (
    file === "pnpm-lock.yaml" ||
    file === "pnpm-workspace.yaml" ||
    file === "package.json" ||
    /(^|\/)package\.json$/.test(file)
  );
}

function isFullValidationPath(file) {
  return (
    file === "package.json" ||
    file === "pnpm-lock.yaml" ||
    file === "pnpm-workspace.yaml" ||
    file === "turbo.json" ||
    file === "tsconfig.json" ||
    file.startsWith("packages/typescript-config/") ||
    file.startsWith("scripts/") ||
    file.startsWith(".github/") ||
    file === ".oxlintrc.json" ||
    file === ".oxlintrc.quality.json" ||
    file === ".oxfmtrc.json"
  );
}

function classifyFile(file) {
  if (!file) return { kind: "unknown" };
  if (isSkillsMarkdown(file)) return { kind: "skills" };
  if (isDocumentation(file)) return { kind: "docs" };
  if (isFullValidationPath(file)) return { kind: "full", reason: file };
  if (file.startsWith("apps/web/") || file.startsWith("packages/ui/")) {
    return { kind: "jobs", jobs: ["web"] };
  }
  if (file.startsWith("packages/db/")) {
    return { kind: "jobs", jobs: ["web"] };
  }
  if (file.startsWith("apps/cli/")) {
    return { kind: "jobs", jobs: ["search", "gateway", "mcp"] };
  }
  if (file.startsWith("apps/gateway/")) {
    return { kind: "jobs", jobs: ["gateway", "mcp"] };
  }
  if (
    file.startsWith("apps/mcp-local/") ||
    file.startsWith("apps/mcp-worker/") ||
    file.startsWith("packages/mcp-server/")
  ) {
    return { kind: "jobs", jobs: ["mcp"] };
  }
  if (
    file.startsWith("packages/core/") ||
    file.startsWith("packages/providers/") ||
    file.startsWith("packages/llm/") ||
    file.startsWith("packages/agent-runtime/") ||
    file.startsWith("packages/gateway-client/") ||
    file.startsWith("packages/gateway-contracts/")
  ) {
    return { kind: "jobs", jobs: ["search", "gateway", "mcp"] };
  }
  if (isLockfileInput(file)) {
    return { kind: "full", reason: file };
  }
  return { kind: "unknown", reason: file };
}

export function classifyChanges(files, { forceFull = false, reason } = {}) {
  const changed = [
    ...new Set((files || []).map(normalizePath).filter(Boolean)),
  ];
  if (forceFull) {
    return {
      full: true,
      fallback: false,
      reason: reason || "full validation requested",
      files: changed,
      jobs: { ...FULL_JOBS },
    };
  }
  if (changed.length === 0) {
    return {
      full: true,
      fallback: true,
      reason:
        "no changed files were available; falling back to full validation",
      files: changed,
      jobs: { ...FULL_JOBS },
    };
  }

  const jobs = emptyJobs();
  const reasons = [];
  let sawDocs = false;
  let sawSkills = false;
  let sawCode = false;

  for (const file of changed) {
    const classified = classifyFile(file);
    if (classified.kind === "full") {
      return {
        full: true,
        fallback: false,
        reason: `full validation required by ${classified.reason}`,
        files: changed,
        jobs: { ...FULL_JOBS },
      };
    }
    if (classified.kind === "unknown") {
      return {
        full: true,
        fallback: true,
        reason: `unknown path ${classified.reason}; falling back to full validation`,
        files: changed,
        jobs: { ...FULL_JOBS },
      };
    }
    if (classified.kind === "docs") {
      sawDocs = true;
      reasons.push(`${file} is documentation`);
      continue;
    }
    if (classified.kind === "skills") {
      sawSkills = true;
      reasons.push(`${file} is skills markdown`);
      continue;
    }
    sawCode = true;
    enable(jobs, ...classified.jobs);
    reasons.push(`${file} -> ${classified.jobs.join(", ")}`);
    if (isLockfileInput(file)) jobs.lockfile = true;
  }

  if (!sawCode) {
    jobs.quality = true;
    return {
      full: false,
      fallback: false,
      reason:
        sawSkills && !sawDocs
          ? "skills markdown only"
          : "documentation-only change",
      files: changed,
      jobs,
    };
  }

  jobs.quality = true;
  if (changed.some(isLockfileInput)) jobs.lockfile = true;
  return {
    full: false,
    fallback: false,
    reason: reasons.join("; "),
    files: changed,
    jobs,
  };
}

function git(args, { allowFail = false } = {}) {
  const result = spawnSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    if (allowFail) return null;
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

function commitExists(rev) {
  if (!rev) return false;
  const result = spawnSync("git", ["cat-file", "-e", `${rev}^{commit}`], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return result.status === 0;
}

export function listChangedFiles({ base, head = "HEAD" } = {}) {
  if (!base || !head) {
    return {
      ok: false,
      files: [],
      error: "missing Git comparison metadata",
    };
  }
  if (!commitExists(base) || !commitExists(head)) {
    git(["fetch", "--no-tags", "--prune", "origin", base, head], {
      allowFail: true,
    });
  }
  if (!commitExists(base) || !commitExists(head)) {
    return {
      ok: false,
      files: [],
      error: `unable to resolve comparison revisions ${base}...${head}`,
    };
  }
  const mergeBase = git(["merge-base", base, head], { allowFail: true });
  if (!mergeBase) {
    return {
      ok: false,
      files: [],
      error: `unable to compute merge-base for ${base}...${head}`,
    };
  }
  const output = git(
    ["diff", "--name-status", "-M", `${mergeBase.trim()}...${head}`],
    { allowFail: true },
  );
  if (output == null) {
    return {
      ok: false,
      files: [],
      error: "git diff failed",
    };
  }
  const files = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = parts[0] || "";
    if (status.startsWith("R") || status.startsWith("C")) {
      if (parts[1]) files.push(parts[1]);
      if (parts[2]) files.push(parts[2]);
    } else if (parts[1]) {
      files.push(parts[1]);
    }
  }
  return { ok: true, files, error: null };
}

function parseArgs(argv) {
  const opts = {
    base: process.env.POROS_CI_BASE || "",
    head: process.env.POROS_CI_HEAD || "HEAD",
    files: [],
    full: false,
    reason: "",
    out: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base" && argv[i + 1]) opts.base = argv[++i];
    else if (arg === "--head" && argv[i + 1]) opts.head = argv[++i];
    else if (arg === "--files") {
      while (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        opts.files.push(argv[++i]);
      }
    } else if (arg === "--full") opts.full = true;
    else if (arg === "--reason" && argv[i + 1]) opts.reason = argv[++i];
    else if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
  }
  return opts;
}

function writeGithubOutputs(result) {
  const dest = process.env.GITHUB_OUTPUT;
  if (!dest) return;
  const lines = [
    `full=${result.full}`,
    `fallback=${result.fallback}`,
    `reason=${result.reason.replace(/\n/g, " ")}`,
    ...JOBS.map((job) => `${job}=${result.jobs[job]}`),
  ];
  appendFileSync(dest, `${lines.join("\n")}\n`);
}

function writeSummary(result) {
  const dest = process.env.GITHUB_STEP_SUMMARY;
  if (!dest) return;
  const selected = JOBS.filter((job) => result.jobs[job]);
  const skipped = JOBS.filter((job) => !result.jobs[job]);
  const body = [
    "## Affected CI selection",
    "",
    `- Full validation: ${result.full ? "yes" : "no"}`,
    `- Fallback: ${result.fallback ? "yes" : "no"}`,
    `- Reason: ${result.reason}`,
    `- Selected: ${selected.join(", ") || "(none)"}`,
    `- Skipped: ${skipped.join(", ") || "(none)"}`,
    "",
  ].join("\n");
  appendFileSync(dest, body);
}

export function detectAffected(opts) {
  if (opts.full) {
    return classifyChanges(opts.files, {
      forceFull: true,
      reason: opts.reason || "full validation requested",
    });
  }
  if (opts.files.length > 0) {
    return classifyChanges(opts.files);
  }
  const compared = listChangedFiles({ base: opts.base, head: opts.head });
  if (!compared.ok) {
    return classifyChanges([], {
      forceFull: true,
      reason: `${compared.error}; falling back to full validation`,
    });
  }
  const result = classifyChanges(compared.files);
  if (compared.files.length === 0) {
    return classifyChanges([], {
      forceFull: true,
      reason: "comparison produced no files; falling back to full validation",
    });
  }
  return result;
}

const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const eventName = process.env.GITHUB_EVENT_NAME || "";
    if (
      !opts.full &&
      opts.files.length === 0 &&
      (eventName === "push" || eventName === "schedule")
    ) {
      opts.full = true;
      opts.reason = `${eventName} validation is comprehensive`;
    }
    const result = detectAffected(opts);
    console.log(JSON.stringify(result, null, 2));
    writeGithubOutputs(result);
    writeSummary(result);
    if (opts.out) writeFileSync(opts.out, JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error);
    const fallback = classifyChanges([], {
      forceFull: true,
      reason: "change detection failed; falling back to full validation",
    });
    writeGithubOutputs(fallback);
    writeSummary(fallback);
    process.exitCode = 1;
  }
}
