import { test } from "node:test";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import {
  classifyChanges,
  detectAffected,
  listChangedFiles,
} from "./detect-affected.mjs";

function jobsOf(files) {
  return classifyChanges(files).jobs;
}

test("web-only change selects web", () => {
  assert.deepEqual(jobsOf(["apps/web/app/page.tsx"]), {
    search: false,
    gateway: false,
    mcp: false,
    web: true,
    quality: true,
    lockfile: false,
  });
});

test("ui-only change selects web", () => {
  assert.equal(jobsOf(["packages/ui/src/components/button.tsx"]).web, true);
  assert.equal(jobsOf(["packages/ui/src/components/button.tsx"]).search, false);
});

test("database schema change selects web", () => {
  assert.equal(jobsOf(["packages/db/prisma/schema.prisma"]).web, true);
  assert.equal(jobsOf(["packages/db/prisma/schema.prisma"]).mcp, false);
});

test("cli-only change selects search, gateway, and mcp", () => {
  assert.deepEqual(jobsOf(["apps/cli/src/cli.ts"]), {
    search: true,
    gateway: true,
    mcp: true,
    web: false,
    quality: true,
    lockfile: false,
  });
});

test("gateway-only change selects gateway and mcp", () => {
  const jobs = jobsOf(["apps/gateway/src/index.ts"]);
  assert.equal(jobs.gateway, true);
  assert.equal(jobs.mcp, true);
  assert.equal(jobs.search, false);
  assert.equal(jobs.web, false);
});

test("mcp worker-only change selects mcp", () => {
  const jobs = jobsOf(["apps/mcp-worker/src/index.ts"]);
  assert.equal(jobs.mcp, true);
  assert.equal(jobs.search, false);
  assert.equal(jobs.gateway, false);
});

test("local mcp change selects mcp", () => {
  const jobs = jobsOf(["apps/mcp-local/src/stdio.ts"]);
  assert.equal(jobs.mcp, true);
  assert.equal(jobs.search, false);
  assert.equal(jobs.gateway, false);
  assert.equal(jobs.web, false);
});

test("shared mcp-server change selects mcp for both consumers", () => {
  const jobs = jobsOf(["packages/mcp-server/src/server.ts"]);
  assert.equal(jobs.mcp, true);
  assert.equal(jobs.search, false);
  assert.equal(jobs.gateway, false);
  assert.equal(jobs.web, false);
});

test("legacy apps/mcp path is unknown and falls back to full validation", () => {
  const result = classifyChanges(["apps/mcp/src/server.ts"]);
  assert.equal(result.full, true);
  assert.equal(result.fallback, true);
  assert.equal(result.jobs.mcp, true);
});

test("core and provider package changes select backend jobs", () => {
  for (const file of [
    "packages/core/src/engine.ts",
    "packages/providers/src/catalog.ts",
  ]) {
    const jobs = jobsOf([file]);
    assert.equal(jobs.search, true);
    assert.equal(jobs.gateway, true);
    assert.equal(jobs.mcp, true);
    assert.equal(jobs.web, false);
  }
});

test("shared gateway contracts select backend consumers", () => {
  const jobs = jobsOf(["packages/gateway-contracts/src/index.ts"]);
  assert.equal(jobs.search, true);
  assert.equal(jobs.gateway, true);
  assert.equal(jobs.mcp, true);
});

test("typescript config, lockfile, and root package.json require full validation", () => {
  for (const file of [
    "packages/typescript-config/base.json",
    "pnpm-lock.yaml",
    "package.json",
  ]) {
    const result = classifyChanges([file]);
    assert.equal(result.full, true);
    assert.equal(result.jobs.web, true);
    assert.equal(result.jobs.mcp, true);
  }
});

const qualityOnly = {
  search: false,
  gateway: false,
  mcp: false,
  web: false,
  quality: true,
  lockfile: false,
};

function assertLight(result) {
  assert.equal(result.full, false, result.reason);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.jobs, qualityOnly);
}

function assertFull(result, fallback) {
  assert.equal(result.full, true, result.reason);
  assert.equal(result.fallback, fallback, result.reason);
  assert.deepEqual(result.jobs, {
    search: true,
    gateway: true,
    mcp: true,
    web: true,
    quality: true,
    lockfile: true,
  });
}

test("PR #63 skips application jobs including MCP browser E2E and lockfile verification", () => {
  // GitHub's complete changed-file list, including three deleted symlinks.
  const files = [
    ".agents/skills/build-with-exa/SKILL.md",
    ".agents/skills/build-with-exa/references/answer.md",
    ".agents/skills/build-with-exa/references/contents.md",
    ".agents/skills/build-with-exa/references/search.md",
    ".agents/skills/build-with-exa/references/snapshot.md",
    ".agents/skills/jobspipe-job-search/SKILL.md",
    ".devin/skills/jobspipe-job-search",
    ".grok/skills/jobspipe-job-search",
    ".ona/skills/jobspipe-job-search",
    "apps/web/.agents/skills/ui-ux-pro-max/SKILL.md",
    "apps/web/.agents/skills/ui-ux-pro-max/scripts/design_system.py",
    "apps/web/.agents/skills/ui-ux-pro-max/scripts/tests/fixtures/relevance-thresholds.json",
    "apps/web/.agents/skills/ui-ux-pro-max/scripts/tests/test_persist_slug.py",
    "apps/web/.agents/skills/ui-ux-pro-max/scripts/tests/test_query_contract_order.py",
    "apps/web/skills-lock.json",
    "skills-lock.json",
  ];
  const result = classifyChanges(files);
  assertLight(result);
  assert.equal(result.reason, "skills-only change");
});

test("agent assets and lockfiles match only at repository or workspace roots", () => {
  for (const file of [
    "skills/poros/SKILL.md",
    "skills/poros/references/guide.md",
    "skills/poros/fixtures/sample.yml",
    ".agents/skills/example/test.py",
    ".claude/skills/example",
    ".devin/skills/example",
    ".grok/skills/example",
    ".ona/skills/example",
    "apps/web/.claude/skills/example",
    "apps/web/.agents/skills/example/assets/icon.svg",
    "packages/core/.agents/skills/example/tests/fixtures/package.json",
    "packages/core/skills/example/SKILL.md",
    "skills-lock.json",
    "apps/web/skills-lock.json",
    "packages/ui/skills-lock.json",
  ]) {
    const result = classifyChanges([file]);
    assertLight(result);
    assert.equal(result.reason, "skills-only change", file);
  }
});

test("documentation and mixed documentation/Skills changes stay lightweight", () => {
  const docs = ["docs/cli.md", "README.md", "apps/web/AGENTS.md"];
  assertLight(classifyChanges(docs));
  assert.equal(classifyChanges(docs).reason, "documentation-only change");
  assertLight(classifyChanges([...docs, ".grok/skills/example"]));
});

test("Skills leave application selection and dependency checks unchanged", () => {
  for (const file of [
    "apps/web/app/skills/page.tsx",
    "apps/web/modules/skills-lock.json",
    "apps/web/.unknown/skills/tool.py",
    "packages/ui/src/skills-menu.tsx",
    "packages/db/prisma/schema.prisma",
    "packages/core/src/skills/index.ts",
    "packages/providers/src/extraction/skills.ts",
    "apps/gateway/src/index.ts",
    "apps/cli/src/cli.ts",
    "apps/mcp-worker/src/index.ts",
    "apps/web/package.json",
  ]) {
    const expected = jobsOf([file]);
    assert.notDeepEqual(expected, qualityOnly, file);
    const result = classifyChanges([
      "apps/web/skills-lock.json",
      file,
      ".devin/skills/tool",
      ".agents/skills/fixture/package.json",
    ]);
    assert.equal(result.full, false, file);
    assert.deepEqual(result.jobs, expected, file);
  }
  assert.equal(jobsOf(["apps/web/package.json"]).lockfile, true);
});

test("Skills cannot mask global inputs or unknown paths", () => {
  for (const file of [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "turbo.json",
    ".github/workflows/ci.yml",
    "scripts/detect-affected.mjs",
  ]) {
    assertFull(classifyChanges(["skills-lock.json", file]), false);
  }
  for (const file of [
    "mystery/tool.bin",
    ".other/skills/asset",
    ".agents/skills-old/tool",
    "skills-lock.json.bak",
  ]) {
    assertFull(classifyChanges([".grok/skills/tool", file]), true);
  }
});

test("mixed web and backend changes execute the union of checks", () => {
  const jobs = jobsOf(["apps/web/app/page.tsx", "packages/core/src/engine.ts"]);
  assert.equal(jobs.web, true);
  assert.equal(jobs.search, true);
  assert.equal(jobs.gateway, true);
  assert.equal(jobs.mcp, true);
});

test("deleted or renamed source files still classify by path", () => {
  const jobs = jobsOf([
    "apps/mcp-worker/src/oauth.ts",
    "apps/web/old-page.tsx",
  ]);
  assert.equal(jobs.mcp, true);
  assert.equal(jobs.web, true);
});

test("workflow configuration and unknown paths fall back to full validation", () => {
  assert.equal(classifyChanges([".github/workflows/ci.yml"]).full, true);
  const unknown = classifyChanges(["mystery/tool.bin"]);
  assert.equal(unknown.full, true);
  assert.equal(unknown.fallback, true);
});

function repository(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "poros-ci-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "CI Test");
  git("config", "user.email", "ci@example.test");
  git("config", "commit.gpgSign", "false");
  const commit = (file, content = "fixture") => {
    if (file) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), content);
    }
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const push = (base, head) =>
    detectAffected({ cwd, eventName: "push", base, head });
  return { cwd, git, commit, push };
}

test("push checks the entire range even when the last commit only changes docs", (t) => {
  const { commit, push } = repository(t);
  const base = commit("README.md");
  const skills = commit(".agents/skills/tool/tests/run.py");
  const docs = commit("docs/ci.md");
  assertLight(push(base, skills));
  assertLight(push(skills, docs));
  assertLight(push(base, docs));
  const app = commit("apps/web/app/page.tsx");
  commit(".agents/skills/fixture/package.json");
  const head = commit("README.md", "updated");
  assertLight(push(app, head));
  assertFull(push(docs, app), false);
  assertFull(push(docs, head), false);
  const lock = commit("pnpm-lock.yaml");
  assertFull(push(head, lock), false);
  assertFull(push(lock, commit("unknown")), true);
});

test("PR uses merge-base while push compares both endpoints on diverged histories", (t) => {
  const { cwd, git, commit, push } = repository(t);
  const common = commit("README.md");
  const base = commit("apps/gateway/src/index.ts");
  git("checkout", "-q", "-b", "feature", common);
  const head = commit(".agents/skills/tool/config.yaml");
  const pr = detectAffected({ cwd, eventName: "pull_request", base, head });
  assertLight(pr);
  assert.deepEqual(pr.files, [".agents/skills/tool/config.yaml"]);
  assertFull(push(base, head), false);
});

test("deleted symlinks and both sides of a rename are classified from Git", (t) => {
  const { cwd, git, commit, push } = repository(t);
  const link = ".devin/skills/tool";
  mkdirSync(join(cwd, dirname(link)), { recursive: true });
  symlinkSync("../../.agents/skills/tool", join(cwd, link));
  const base = commit("apps/web/example.ts");
  git("rm", link);
  const removed = commit();
  assertLight(push(base, removed));
  const asset = ".agents/skills/tool/示例\tfile.ts";
  mkdirSync(join(cwd, dirname(asset)), { recursive: true });
  git("mv", "apps/web/example.ts", asset);
  const moved = commit();
  git("mv", asset, "apps/web/renamed.ts");
  const restored = commit();
  for (const [from, to, web] of [
    [removed, moved, "apps/web/example.ts"],
    [moved, restored, "apps/web/renamed.ts"],
  ]) {
    const pr = detectAffected({
      cwd,
      eventName: "pull_request",
      base: from,
      head: to,
    });
    assert.deepEqual(pr.files.sort(), [asset, web].sort());
    assert.deepEqual(pr.jobs, jobsOf([web]));
    assertFull(push(from, to), false);
  }
});

test("invalid or incomplete Git comparisons fall back to all jobs", (t) => {
  const { cwd, commit, push, git } = repository(t);
  const base = commit("README.md");
  const head = commit("docs/ci.md");
  assert.equal(listChangedFiles({ cwd, base: "", head }).ok, false);
  assertFull(detectAffected({ cwd, base: "", head }), true);
  for (const invalid of [
    undefined,
    "",
    "0".repeat(40),
    "HEAD",
    "bad-sha",
    "f".repeat(40),
  ]) {
    assertFull(push(invalid, head), true);
    assertFull(push(base, invalid), true);
  }
  assertFull(push(base, base), true);
  assertFull(detectAffected({ cwd, base, head: base }), true);
  assertFull(detectAffected({ cwd, eventName: "schedule", base, head }), false);

  // Both commits resolve, but Git cannot diff without the head tree.
  const tree = git("rev-parse", "HEAD^{tree}");
  rmSync(join(cwd, ".git/objects", tree.slice(0, 2), tree.slice(2)));
  const failed = push(base, head);
  assertFull(failed, true);
  assert.match(failed.reason, /git diff failed/);
});

test("push CLI reports the selected and skipped jobs in JSON and the Actions summary", (t) => {
  const { cwd, commit } = repository(t);
  const base = commit("README.md");
  const head = commit("apps/web/skills-lock.json");
  const script = join(cwd, "scripts/detect-affected.mjs");
  mkdirSync(dirname(script));
  copyFileSync(new URL("./detect-affected.mjs", import.meta.url), script);
  const output = join(cwd, "outputs");
  const summary = join(cwd, "summary");
  const result = JSON.parse(
    execFileSync(process.execPath, [script], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "push",
        POROS_CI_BASE: base,
        POROS_CI_HEAD: head,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    }),
  );
  assertLight(result);
  assert.equal(result.eventName, "push");
  assert.deepEqual(result.selected, ["quality"]);
  assert.deepEqual(result.skipped, [
    "search",
    "gateway",
    "mcp",
    "web",
    "lockfile",
  ]);
  const flags = readFileSync(output, "utf8");
  for (const [key, value] of Object.entries(qualityOnly)) {
    assert.ok(flags.split("\n").includes(`${key}=${value}`));
  }
  const markdown = readFileSync(summary, "utf8");
  for (const line of [
    "Trigger event: push",
    "Full validation: no",
    "Fallback: no",
    "Reason: skills-only change",
    "Selected jobs: quality",
    "Skipped jobs: search, gateway, mcp, web, lockfile",
  ])
    assert.ok(markdown.includes(line), markdown);
});
