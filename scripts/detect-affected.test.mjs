import { test } from "node:test";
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

test("documentation-only and skills markdown-only skip application jobs", () => {
  const docs = classifyChanges(["docs/cli.md", "README.md"]);
  assert.equal(docs.jobs.search, false);
  assert.equal(docs.jobs.web, false);
  assert.equal(docs.jobs.quality, true);
  const skills = classifyChanges(["skills/poros/SKILL.md"]);
  assert.equal(skills.jobs.mcp, false);
  assert.equal(skills.jobs.quality, true);
  assert.equal(skills.reason, "skills markdown only");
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

test("missing Git comparison metadata falls back to full validation", () => {
  const compared = listChangedFiles({ base: "", head: "HEAD" });
  assert.equal(compared.ok, false);
  const result = detectAffected({
    base: "",
    head: "HEAD",
    files: [],
    full: false,
    reason: "",
    out: "",
  });
  assert.equal(result.full, true);
  assert.match(result.reason, /missing Git comparison metadata/);
});

test("failed change detection requests full validation", () => {
  const result = detectAffected({
    base: "definitely-missing-base-revision",
    head: "HEAD",
    files: [],
    full: false,
    reason: "",
    out: "",
  });
  assert.equal(result.full, true);
  assert.match(result.reason, /falling back to full validation/);
});
