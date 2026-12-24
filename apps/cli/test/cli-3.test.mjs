import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bin, env, secret, workspace, json } from "./cli-helpers.mjs";

test("CLI validates scopeStrategy and distinguishes combined, budget-limited per-scope, and partial scope failure in output", (t) => {
  const dir = workspace(t, {
    schemaVersion: 1,
    providers: {
      exa: {
        enabled: true,
        options: {
          scopeStrategy: "per-scope",
          scopes: [
            "ats",
            "career-sites",
            "job-boards",
            "community",
            "open-source",
          ],
        },
      },
      firecrawl: {
        enabled: false,
        options: {
          scopeStrategy: "per-scope",
          scopes: ["ats", "community"],
        },
      },
    },
    execution: { requestBudget: 3 },
  });
  assert.equal(json(dir, ["config", "validate"]).body.valid, true);

  // Invalid scopeStrategy fails offline config validation cleanly.
  writeFileSync(
    join(dir, "invalid.json"),
    JSON.stringify({
      schemaVersion: 1,
      providers: {
        exa: { enabled: true, options: { scopeStrategy: "adaptive" } },
      },
    }),
  );
  assert.equal(
    json(dir, ["config", "validate", "--config", "invalid.json"], 2).body.error
      .code,
    "invalid-input",
  );

  // Mocked offline CLI subprocess: 5 scopes with default budget=3 -> partial (exit 3), 2 skipped scopes reported.
  const preload = join(dir, "mock-exa-transport.mjs");
  writeFileSync(
    preload,
    `globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.includeDomains?.includes("news.ycombinator.com")) {
        return new Response("upstream error", { status: 503 });
      }
      if (body.includeDomains?.includes("boards.greenhouse.io")) {
        return Response.json({
          costDollars: { total: 0.005 },
          results: [{ title: "Senior Frontend Engineer", url: "https://boards.greenhouse.io/acme/jobs/1", highlights: ["TypeScript React role"] }],
        });
      }
      if (!body.includeDomains && body.query.includes("job opening careers")) {
        return Response.json({
          costDollars: { total: 0.005 },
          results: [{ title: "Frontend Engineer", url: "https://careers.acme.dev/jobs/fe-2", highlights: ["Employer career site"] }],
        });
      }
      if (body.includeDomains?.includes("wellfound.com")) {
        return Response.json({
          costDollars: { total: 0.005 },
          results: [{ title: "React Engineer", url: "https://wellfound.com/jobs/3", highlights: ["Startup role"] }],
        });
      }
      return Response.json({ costDollars: { total: 0.005 }, results: [] });
    };`,
  );

  const runPreloaded = (args) => {
    const proc = spawnSync(
      process.execPath,
      ["--import", preload, bin, ...args],
      {
        cwd: dir,
        env: { ...env, EXA_API_KEY: secret },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.ifError(proc.error);
    assert.ok(!(proc.stdout + proc.stderr).includes(secret));
    return { code: proc.status, stdout: proc.stdout, stderr: proc.stderr };
  };

  // Budget-limited per-scope (JSON + human)
  const budgetJson = runPreloaded([
    "search",
    "Frontend Engineer",
    "--format",
    "json",
  ]);
  assert.equal(budgetJson.code, 3, budgetJson.stderr);
  const parsedBudget = JSON.parse(budgetJson.stdout);
  assert.equal(parsedBudget.metadata.providers[0].strategy, "per-scope");
  assert.equal(parsedBudget.metadata.providers[0].executedUnits, 3);
  assert.equal(parsedBudget.metadata.providers[0].skippedUnits, 2);
  assert.match(
    budgetJson.stderr,
    /skipped: community \(budget\), open-source \(budget\)/,
  );

  const budgetHuman = runPreloaded(["search", "Frontend Engineer"]);
  assert.equal(budgetHuman.code, 3);
  assert.match(
    budgetHuman.stdout,
    /exa \[per-scope · 3\/5 scopes executed · skipped: community \(budget\), open-source \(budget\)\]/,
  );

  // Partial scope failure (community fails with 503 while ats & career-sites succeed)
  writeFileSync(
    join(dir, "partial-fail.json"),
    JSON.stringify({
      schemaVersion: 1,
      providers: {
        exa: {
          enabled: true,
          options: {
            scopeStrategy: "per-scope",
            scopes: ["ats", "career-sites", "community"],
          },
        },
      },
      execution: { requestBudget: 4, retries: 0 },
    }),
  );
  const partialFail = runPreloaded([
    "search",
    "Frontend Engineer",
    "--config",
    "partial-fail.json",
  ]);
  assert.equal(partialFail.code, 3);
  assert.match(partialFail.stderr, /exa \[community\] — unavailable/);
  assert.match(partialFail.stdout, /failed: community \(error\)/);
  assert.match(partialFail.stdout, /Senior Frontend Engineer/);
});
