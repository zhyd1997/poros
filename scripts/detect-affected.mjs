#!/usr/bin/env node
/**
 * Classify changed files into CI validation groups.
 *
 * Pull requests use the merge-base of the PR base and head. Pushes compare
 * the before and after commits directly. Missing or ambiguous comparison
 * data falls back to full validation.
 *
 * Usage:
 *   node scripts/detect-affected.mjs [--base <sha>] [--head <sha>] [--files <path>...]
 *   node scripts/detect-affected.mjs --full --reason "manual check"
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

function isSkillsPath(file) {
  // Only strip a workspace prefix. A nested app/skills route is application code.
  const local = file.replace(/^(?:apps|packages)\/[^/]+\//, "");
  return (
    local === "skills-lock.json" ||
    /^(?:\.(?:agents|claude|devin|grok|ona)\/)?skills\//.test(local)
  );
}

function isDocumentation(file) {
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
  if (isSkillsPath(file)) return { kind: "skills" };
  if (isDocumentation(file)) return { kind: "docs" };
  if (isFullValidationPath(file)) return { kind: "full" };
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
    return { kind: "full" };
  }
  return { kind: "unknown" };
}

function fullValidation(files, reason, fallback = false) {
  return {
    full: true,
    fallback,
    reason: fallback ? `${reason}; falling back to full validation` : reason,
    files,
    jobs: { ...FULL_JOBS },
  };
}

export function classifyChanges(
  files = [],
  { forceFull = false, reason, eventName } = {},
) {
  const changed = [
    ...new Set(files.map((f) => f.replace(/^\.\//, "")).filter(Boolean)),
  ];
  if (forceFull) {
    return fullValidation(changed, reason || "full validation requested");
  }
  if (!changed.length) {
    return fullValidation(changed, "no changed files were available", true);
  }

  const jobs = emptyJobs();
  jobs.quality = true;
  const workspaces = new Set();
  let sawDocs = false;
  let sawSkills = false;
  for (const file of changed) {
    const classified = classifyFile(file);
    if (classified.kind === "full") {
      return fullValidation(changed, `full validation required by ${file}`);
    }
    if (classified.kind === "unknown") {
      return fullValidation(changed, `unknown path ${file}`, true);
    }
    if (classified.kind === "docs") sawDocs = true;
    else if (classified.kind === "skills") sawSkills = true;
    else {
      workspaces.add(file.split("/", 2).join("/"));
      enable(jobs, ...classified.jobs);
      if (isLockfileInput(file)) jobs.lockfile = true;
    }
  }
  if (workspaces.size && eventName === "push") {
    return fullValidation(changed, "push includes application changes");
  }
  let summary = `affected workspaces: ${[...workspaces].join(", ")}`;
  if (workspaces.size === 0) {
    summary = sawSkills ? "skills-only change" : "documentation-only change";
    if (sawSkills && sawDocs) summary = "skills and documentation only";
  }
  return {
    full: false,
    fallback: false,
    reason: summary,
    files: changed,
    jobs,
  };
}

function validSha(sha) {
  return /^[a-f0-9]{40}$/i.test(sha) && !/^0+$/.test(sha);
}

export function listChangedFiles({
  base,
  head,
  cwd = ROOT,
  eventName = "pull_request",
} = {}) {
  const push = eventName === "push";
  if (!push) head ??= "HEAD";
  const error = (message) => ({ ok: false, files: [], error: message });
  if (!base || !head) return error("missing Git comparison metadata");
  if (push && (!validSha(base) || !validSha(head))) {
    return error("invalid push SHA");
  }

  function git(...args) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    return result.status === 0 && !result.error ? result.stdout : null;
  }

  function resolveCommit(ref) {
    const resolve = () =>
      git(
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${ref}^{commit}`,
      )?.trim();
    let commit = resolve();
    if (!commit && validSha(ref)) {
      git("fetch", "--no-tags", "origin", ref);
      commit = resolve();
    }
    return commit;
  }

  const from = resolveCommit(base);
  const to = resolveCommit(head);
  if (!from || !to) return error("unable to resolve comparison revisions");
  const start = push ? from : git("merge-base", from, to)?.trim();
  if (!start) return error("unable to compute merge-base");
  // Report both paths of a rename, including tabs or newlines in filenames.
  const output = git(
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    start,
    to,
    "--",
  );
  if (output == null) return error("git diff failed");
  return { ok: true, files: output.split("\0").filter(Boolean), error: null };
}

function parseArgs(argv) {
  const opts = {
    base: process.env.POROS_CI_BASE || "",
    head: process.env.POROS_CI_HEAD,
    eventName: process.env.GITHUB_EVENT_NAME || "pull_request",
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
    `reason=${result.reason.replace(/[\r\n]/g, " ")}`,
    ...JOBS.map((job) => `${job}=${result.jobs[job]}`),
  ];
  appendFileSync(dest, `${lines.join("\n")}\n`);
}

function writeSummary(result) {
  const dest = process.env.GITHUB_STEP_SUMMARY;
  if (!dest) return;
  const { selected, skipped } = result;
  const reason = result.reason
    .replace(/[\r\n]/g, " ")
    .replace(/[\\\x60*_{}[\]()<>!|#]/g, "\\$&");
  const body = [
    "## Affected CI selection",
    "",
    `- Trigger event: ${result.eventName}`,
    `- Full validation: ${result.full ? "yes" : "no"}`,
    `- Fallback: ${result.fallback ? "yes" : "no"}`,
    `- Reason: ${reason}`,
    `- Selected jobs: ${selected.join(", ") || "(none)"}`,
    `- Skipped jobs: ${skipped.join(", ") || "(none)"}`,
    "",
  ].join("\n");
  appendFileSync(dest, body);
}

function selectValidation(opts, eventName) {
  const { files = [], full, reason } = opts;
  if (full) return classifyChanges(files, { forceFull: true, reason });
  if (!["push", "pull_request"].includes(eventName)) {
    return fullValidation(files, `${eventName} validation is comprehensive`);
  }
  const diff = files.length ? { ok: true, files } : listChangedFiles(opts);
  if (!diff.ok) return fullValidation([], diff.error, true);
  return classifyChanges(diff.files, { eventName });
}

function report(eventName, selection) {
  return {
    eventName,
    ...selection,
    selected: JOBS.filter((job) => selection.jobs[job]),
    skipped: JOBS.filter((job) => !selection.jobs[job]),
  };
}

export function detectAffected(opts = {}) {
  const eventName = opts.eventName || "pull_request";
  return report(eventName, selectValidation(opts, eventName));
}

const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = detectAffected(opts);
    console.log(JSON.stringify(result, null, 2));
    writeGithubOutputs(result);
    writeSummary(result);
    if (opts.out) writeFileSync(opts.out, JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error);
    const fallback = report(
      process.env.GITHUB_EVENT_NAME || "pull_request",
      fullValidation([], "change detection failed", true),
    );
    writeGithubOutputs(fallback);
    writeSummary(fallback);
    process.exitCode = 1;
  }
}
