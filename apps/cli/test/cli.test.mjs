import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const bin = fileURLToPath(new URL("../bin/poros", import.meta.url));
const env = { ...process.env };
delete env.EXA_API_KEY;
const secret = "test-only-cli-credential";
function workspace(t, config) {
  const dir = mkdtempSync(join(tmpdir(), "poros-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (config !== undefined)
    writeFileSync(join(dir, "poros.json"), JSON.stringify(config));
  return dir;
}
function run(dir, args, overrides = {}) {
  const proc = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    env: { ...env, ...overrides },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(proc.error);
  return { code: proc.status, stdout: proc.stdout, stderr: proc.stderr };
}
function json(dir, args, code = 0, overrides = {}) {
  const result = run(dir, [...args, "--format=json"], overrides);
  assert.equal(result.code, code, result.stderr);
  assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret));
  const body = JSON.parse(result.stdout);
  assert.equal(body.schemaVersion, 1);
  return { body, stderr: result.stderr };
}
const demo = {
  schemaVersion: 1,
  providers: { mock: { enabled: true } },
  request: { query: "Engineer" },
};
test("help, version, and offline provider discovery run from an unrelated directory", (t) => {
  const dir = workspace(t);
  assert.match(run(dir, ["--help"]).stdout, /providers list/);
  assert.match(run(dir, ["--version"]).stdout, /^poros \d+\.\d+\.\d+/);
  assert.match(run(dir, ["version"]).stdout, /^poros \d+\.\d+\.\d+/);
  assert.match(json(dir, ["version"]).body.version, /^\d+\.\d+\.\d+/);
  const { body } = json(dir, ["providers", "list"], 0, {
    EXA_API_KEY: secret,
    SERPAPI_KEY: secret,
  });
  const byId = new Map(body.providers.map((p) => [p.id, p]));
  assert.deepEqual(
    body.providers.map((p) => p.id),
    [
      "exa",
      "firecrawl",
      "greenhouse",
      "headcount-labs",
      "jobo",
      "jobpostings",
      "jobspipe",
      "mock",
      "serpapi",
      "theirstack",
    ],
  );
  assert.equal(byId.get("exa").credentials, "present");
  assert.equal(byId.get("serpapi").credentials, "present");
  assert.equal(byId.get("greenhouse").ready, false);
  assert.ok(body.providers.every((p) => !p.enabled));
  assert.equal(byId.get("mock").fixture, true);
});
test("empty setup gives guidance and explicit mock output identifies fixtures", (t) => {
  const dir = workspace(t);
  assert.match(
    json(dir, ["search", "Engineer"], 2).body.error.message,
    /--providers mock/,
  );
  const human = run(dir, ["search", "Frontend", "--providers", "mock"]);
  assert.equal(human.code, 0);
  assert.match(human.stdout, /Mock fixture/);
  assert.match(human.stdout, /Frontend Engineer/);
  const { body } = json(dir, ["search", "Frontend", "--providers", "mock"]);
  assert.equal(body.metadata.status, "complete");
  assert.equal(body.opportunities.length, 2);
  assert.equal(body.opportunities[0].job.sources[0].provider, "mock");
});
test("explicit file wins over cwd config; flags override request, provider selection and limit", (t) => {
  const dir = workspace(t, { ...demo, request: { query: "no match" } });
  writeFileSync(
    join(dir, "search.json"),
    JSON.stringify({
      ...demo,
      providers: { exa: { enabled: true } },
      request: { query: "Frontend" },
      execution: { maxResults: 3 },
    }),
  );
  const base = ["--config", "search.json", "--providers", "mock"];
  assert.equal(json(dir, ["search", ...base]).body.opportunities.length, 2);
  const { body } = json(dir, ["search", "Platform", "--limit", "1", ...base]);
  assert.deepEqual(
    body.opportunities.map((r) => r.job.title),
    ["Platform Engineer"],
  );
  assert.equal(json(dir, ["search"]).body.opportunities.length, 0);
  assert.equal(
    json(dir, ["config", "validate", "--config", "search.json"]).body.valid,
    true,
  );
});
test("filters use the engine's explicit unknown semantics and support --include-unknown", (t) => {
  const dir = workspace(t, demo);
  for (const args of [
    ["React frontend engineer", "--since", "48h"],
    ["Next.js developer", "--remote"],
    ["Frontend", "--remote"],
    ["Engineer", "--since", "1d"],
    ["Frontend", "--visa-sponsorship"],
    ["Frontend", "--employment-type", "contract"],
    ["Frontend", "--location", "London"],
  ]) {
    const result = json(dir, ["search", ...args]);
    assert.equal(result.body.metadata.status, "complete");
    assert.equal(result.body.opportunities.length, 0);
  }
  const inclusive = json(dir, [
    "search",
    "Frontend",
    "--remote",
    "--include-unknown",
  ]);
  assert.equal(inclusive.body.metadata.status, "complete");
  assert.equal(inclusive.body.opportunities.length, 2);
  assert.equal(inclusive.body.opportunities[0].matchStatus, "uncertain");
  assert.deepEqual(inclusive.body.opportunities[0].uncertainFields, ["remote"]);
  const humanInclusive = run(dir, [
    "search",
    "Frontend",
    "--remote",
    "--include-unknown",
  ]);
  assert.match(humanInclusive.stdout, /uncertain/);
});
test("model, execution limits, and mock options reach the normal engine entry point", (t) => {
  const dir = workspace(t, {
    ...demo,
    providers: { mock: { enabled: true, options: { pageSize: 1 } } },
    request: { query: "no match" },
    llm: { provider: "mock", model: "demo", queries: ["Frontend"] },
    execution: { providerBudgets: { mock: 2 } },
  });
  const { body } = json(dir, ["search"], 3);
  assert.equal(body.metadata.usage.modelInvocations, 1);
  assert.equal(body.metadata.expansion.model, "demo");
  assert.equal(body.metadata.providers[0].stopReason, "budget");
  assert.equal(body.opportunities.length, 1);
});
test("partial and total failures retain search envelopes and send diagnostics to stderr", (t) => {
  const dir = workspace(t);
  const failed = json(
    dir,
    ["search", "TypeScript engineer", "--providers", "exa"],
    4,
  );
  assert.equal(failed.body.metadata.status, "failed");
  assert.match(failed.stderr, /EXA_API_KEY/);
  const partial = json(
    dir,
    ["search", "Engineer", "--providers", "exa,mock"],
    3,
  );
  assert.equal(partial.body.metadata.status, "partial");
  assert.equal(partial.body.opportunities.length, 2);
  assert.match(partial.stderr, /unauthorized/);
});
test("malformed flags and unknown providers produce one safe invocation envelope", (t) => {
  const dir = workspace(t, demo);
  for (const args of [
    ["--unexpected", secret],
    ["search", "Engineer", "--providers", "typo"],
    ["search", "--since", "0d"],
    ["search", "--since", "2years"],
    ["search", "--limit", "-1"],
    ["search", "--limit", "1.5"],
    ["search", "--employment-type", "invalid-type"],
    ["search", "--providers", "greenhouse"],
    ["providers", "list", "--remote"],
  ]) {
    assert.equal(json(dir, args, 2).body.error.code, "invalid-input");
  }
  assert.equal(
    json(dir, ["search", "--config", "missing.json"], 2).body.error.code,
    "invalid-input",
  );
  assert.equal(
    json(
      dir,
      ["search", "Frontend", "--include-unknown", "--confirmed-only"],
      2,
    ).body.error.code,
    "invalid-input",
  );
  assert.equal(
    json(dir, ["search", "Frontend", "--max-candidates", "0"], 2).body.error
      .code,
    "invalid-input",
  );
  assert.equal(
    json(dir, ["search", "Frontend", "--page-size", "0"], 2).body.error.code,
    "invalid-input",
  );
  const capped = json(
    dir,
    [
      "search",
      "Frontend",
      "--providers",
      "mock",
      "--max-candidates",
      "1",
      "--page-size",
      "1",
    ],
    3,
  );
  assert.equal(capped.body.metadata.providers[0].stopReason, "candidate-limit");
  assert.equal(capped.body.opportunities.length, 1);
  const confirmedOnly = json(dir, [
    "search",
    "Frontend",
    "--remote",
    "--confirmed-only",
  ]);
  assert.equal(confirmedOnly.body.opportunities.length, 0);
});
test("config validation checks schema, adapters, and LLM options without credentials or HTTP", (t) => {
  const dir = workspace(t);
  for (const config of [
    { schemaVersion: 2 },
    { schemaVersion: 1, request: { filters: { remote: "yes" } } },
    { schemaVersion: 1, execution: { providerBudgets: { missing: 1 } } },
    { schemaVersion: 1, providers: { unknown: { enabled: true } } },
    { schemaVersion: 1, providers: { exa: { options: { apiKey: secret } } } },
    {
      schemaVersion: 1,
      providers: { exa: { options: { scopes: ["custom"] } } },
    },
    { schemaVersion: 1, providers: { greenhouse: { enabled: true } } },
    { schemaVersion: 1, llm: { provider: "other", model: "x", queries: [] } },
    {
      schemaVersion: 1,
      llm: {
        provider: "openai-compatible",
        model: "gpt-4o-mini",
        options: { apiKey: secret },
      },
    },
    {
      schemaVersion: 1,
      llm: {
        provider: "openai-compatible",
        model: "gpt-4o-mini",
        options: { baseUrl: "http://insecure.invalid/v1" },
      },
    },
  ]) {
    writeFileSync(join(dir, "poros.json"), JSON.stringify(config));
    assert.equal(
      json(dir, ["config", "validate"], 2).body.error.code,
      "invalid-input",
    );
  }
  writeFileSync(join(dir, "poros.json"), secret);
  json(dir, ["config", "validate"], 2);
  writeFileSync(
    join(dir, "poros.json"),
    JSON.stringify({
      schemaVersion: 1,
      execution: {
        maxResults: 10,
        maxCandidates: 50,
        providerPageSize: 25,
      },
      providers: {
        greenhouse: { enabled: true, options: { boards: ["example"] } },
        exa: {
          enabled: true,
          options: {
            scopes: [
              "ats",
              "career-sites",
              "job-boards",
              "community",
              "open-source",
            ],
            searchType: "auto",
          },
        },
        firecrawl: {
          enabled: true,
          options: {
            scopes: ["ats", "job-boards"],
            tbs: "qdr:w",
          },
        },
        jobspipe: { enabled: true, options: { sandbox: true } },
        theirstack: { enabled: true, options: { defaultMaxAgeDays: 14 } },
      },
      llm: {
        provider: "openai-compatible",
        model: "gpt-4o-mini",
        options: { baseUrl: "https://api.openai.com/v1" },
      },
    }),
  );
  assert.equal(json(dir, ["config", "validate"]).body.valid, true);
});
test(
  "SIGINT aborts an in-flight request and exits 130 with one JSON result",
  { timeout: 8000 },
  async (t) => {
    const cwd = workspace(t);
    const preload = join(cwd, "transport.mjs");
    writeFileSync(
      preload,
      `globalThis.fetch=(_,init)=>new Promise((resolve,reject)=>{init.signal.addEventListener("abort",()=>reject(new Error("cancelled")),{once:true});process.send("fetching");});`,
    );
    const proc = spawn(
      process.execPath,
      [
        "--import",
        preload,
        bin,
        "search",
        "engineer",
        "--providers",
        "exa",
        "--format",
        "json",
      ],
      {
        cwd,
        env: { ...env, EXA_API_KEY: secret },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    t.after(() => {
      if (proc.exitCode === null) proc.kill();
    });
    let stdout = "",
      stderr = "";
    proc.stdout.on("data", (c) => (stdout += c));
    proc.stderr.on("data", (c) => (stderr += c));
    proc.once("message", () => proc.kill("SIGINT"));
    const code = await new Promise((resolve, reject) => {
      proc.once("error", reject);
      proc.once("close", resolve);
    });
    assert.equal(code, 130, stderr);
    assert.equal(
      JSON.parse(stdout).metadata.providers[0].stopReason,
      "cancelled",
    );
    assert.ok(!(stdout + stderr).includes(secret));
  },
);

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
test("profile presets, text output, and valid execution flags stay within CLI bounds", (t) => {
  const dir = workspace(t, {
    ...demo,
    profile: "quick",
  });
  const profiledRun = run(dir, [
    "search",
    "Frontend",
    "--providers",
    "mock",
    "--format=json",
  ]);
  assert.ok([0, 3].includes(profiledRun.code), profiledRun.stderr);
  const profiled = JSON.parse(profiledRun.stdout);
  assert.ok(["complete", "partial"].includes(profiled.metadata.status));
  assert.ok(profiled.opportunities.length >= 1);
  const text = run(dir, ["search", "Frontend", "--providers", "mock"]);
  assert.ok([0, 3].includes(text.code), text.stderr);
  assert.match(text.stdout, /Frontend|Engineer|Poros|mock/i);
  const limitedRun = run(dir, [
    "search",
    "Frontend",
    "--providers",
    "mock",
    "--limit",
    "1",
    "--max-candidates",
    "5",
    "--page-size",
    "1",
    "--format=json",
  ]);
  assert.ok([0, 3].includes(limitedRun.code), limitedRun.stderr);
  assert.equal(JSON.parse(limitedRun.stdout).opportunities.length, 1);
  assert.equal(
    json(
      dir,
      ["search", "Frontend", "--providers", "mock", "--limit", "100"],
      2,
    ).body.error.code,
    "invalid-input",
  );
});
