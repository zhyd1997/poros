import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { secret, workspace, run, json, demo } from "./cli-helpers.mjs";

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
      "thejobsapi",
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
