import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BIN = resolve(ROOT, "apps/cli/bin/poros");

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      POROS_EXECUTION_MODE: "direct",
      ...envOverrides,
    },
  });
}

test("CLI covers help, version, config validate, and invalid command/flag errors", () => {
  assert.equal(runCli([]).status, 0);
  assert.match(runCli(["--help"]).stdout, /Usage:/i);
  assert.equal(runCli(["-h"]).status, 0);
  assert.match(runCli(["version"]).stdout.trim(), /^poros \d+\.\d+\.\d+$/);
  assert.match(runCli(["--version"]).stdout.trim(), /^poros \d+\.\d+\.\d+$/);
  assert.match(runCli(["-v"]).stdout.trim(), /^poros \d+\.\d+\.\d+$/);

  assert.notEqual(runCli(["config", "validate"]).status, 0);
  const cfgPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    ".tmp-cli-branch-config.json",
  );
  writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 1,
      providers: { mock: { enabled: true } },
      execution: { maxResults: 5 },
    }),
  );
  try {
    assert.equal(runCli(["config", "validate", "--config", cfgPath]).status, 0);
    const cfgJson = runCli([
      "config",
      "validate",
      "--config",
      cfgPath,
      "--format",
      "json",
    ]);
    assert.equal(cfgJson.status, 0);
    assert.equal(typeof JSON.parse(cfgJson.stdout), "object");
  } finally {
    rmSync(cfgPath, { force: true });
  }

  assert.notEqual(runCli(["nonexistent"]).status, 0);
  assert.notEqual(runCli(["search", "Frontend", "--bogus-flag"]).status, 0);
  assert.notEqual(runCli(["providers", "list", "--remote"]).status, 0);
  assert.notEqual(
    runCli(["providers", "list", "--execution-mode", "invalid"]).status,
    0,
  );
  assert.notEqual(runCli(["providers", "list", "--format", "xml"]).status, 0);
  assert.notEqual(runCli(["search", "--providers", "mock"]).status, 0);
  assert.notEqual(
    runCli(["search", "Frontend", "--providers", "mock", "--since", "bad"])
      .status,
    0,
  );
  assert.notEqual(
    runCli(["search", "Frontend", "--providers", "mock", "--limit", "0"])
      .status,
    0,
  );
  assert.notEqual(
    runCli(["search", "Frontend", "--providers", "does-not-exist"]).status,
    0,
  );
});

test("CLI covers human and JSON output across providers list, search results, empty matches, and filters", () => {
  const providersHuman = runCli(["providers", "list", "--format", "human"]);
  assert.equal(providersHuman.status, 0, providersHuman.stderr);
  assert.match(providersHuman.stdout, /mock/i);

  const searchHuman = runCli([
    "search",
    "Frontend",
    "--providers",
    "mock",
    "--format",
    "human",
  ]);
  assert.equal(searchHuman.status, 0, searchHuman.stderr);
  assert.match(searchHuman.stdout, /Frontend|opportunities|mock/i);

  const emptyHuman = runCli([
    "search",
    "zzznomatchxyz999",
    "--providers",
    "mock",
    "--format",
    "human",
  ]);
  assert.equal(emptyHuman.status, 0, emptyHuman.stderr);

  const filtered = runCli([
    "search",
    "Frontend",
    "--providers",
    "mock",
    "--format",
    "json",
    "--remote",
    "--limit",
    "1",
    "--max-candidates",
    "5",
    "--page-size",
    "5",
    "--since",
    "30d",
    "--location",
    "Remote",
    "--employment-type",
    "full-time",
    "--include-unknown",
  ]);
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.equal(JSON.parse(filtered.stdout).schemaVersion, 1);

  const confirmed = runCli([
    "search",
    "Frontend",
    "--providers",
    "mock",
    "--confirmed-only",
    "--visa-sponsorship",
    "--format",
    "json",
  ]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).schemaVersion, 1);

  // Additional argument validation error branches
  assert.notEqual(
    runCli([
      "search",
      "Frontend",
      "--providers",
      "mock",
      "--include-unknown",
      "--confirmed-only",
    ]).status,
    0,
  );
  assert.notEqual(
    runCli(["search", "Frontend", "--providers", "mock", "--location", " , "])
      .status,
    0,
  );
  assert.notEqual(
    runCli([
      "search",
      "Frontend",
      "--providers",
      "mock",
      "--employment-type",
      "invalid-type",
    ]).status,
    0,
  );
  assert.equal(
    runCli([
      "search",
      "Frontend",
      "--providers",
      "mock",
      "--employment-type",
      "full-time,contract",
      "--max-candidates",
      "abc",
    ]).status,
    2,
  );

  // Profile search (quick) in human and JSON output, plus limit exceeding profile preset (adapted from PR #44)
  const profCfgPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    ".tmp-cli-profile-config.json",
  );
  writeFileSync(
    profCfgPath,
    JSON.stringify({
      schemaVersion: 1,
      profile: "quick",
      providers: { mock: { enabled: true } },
    }),
  );
  try {
    const profJson = runCli([
      "search",
      "Frontend",
      "--providers",
      "mock",
      "--config",
      profCfgPath,
      "--format=json",
    ]);
    assert.ok([0, 3].includes(profJson.status), profJson.stderr);
    const parsedProf = JSON.parse(profJson.stdout);
    assert.ok(["complete", "partial"].includes(parsedProf.metadata.status));

    const profHuman = runCli([
      "search",
      "Frontend",
      "--providers",
      "mock",
      "--config",
      profCfgPath,
    ]);
    assert.ok([0, 3].includes(profHuman.status), profHuman.stderr);
    assert.match(profHuman.stdout, /Frontend|opportunities|mock/i);

    const exceeded = runCli([
      "search",
      "Frontend",
      "--providers",
      "mock",
      "--config",
      profCfgPath,
      "--limit",
      "100",
      "--format=json",
    ]);
    assert.equal(exceeded.status, 2);
    assert.equal(JSON.parse(exceeded.stdout).error.code, "invalid-input");
  } finally {
    rmSync(profCfgPath, { force: true });
  }
});

test("CLI render and search-command cover tags, plan summaries, gateway provider formatting, and profile selection guards", async () => {
  const { searchText, formatGatewayProviderList } =
    await import("../dist/render.js");
  const { runSearchCommand } = await import("../dist/search-command.js");
  const { InputError } = await import("../dist/config.js");

  const rendered = searchText({
    schemaVersion: 1,
    opportunities: [
      {
        score: 0.91,
        matchStatus: "uncertain",
        uncertainFields: ["location"],
        job: {
          title: "Platform\u0007 Engineer",
          company: "Acme",
          locations: ["Remote"],
          remoteEligible: true,
          geoRestrictions: ["US", "CA"],
          applicationUrl: null,
          sources: [{ provider: "exa", url: "https://example.test/job-1" }],
        },
      },
      {
        score: 0.55,
        matchStatus: "uncertain",
        uncertainFields: [],
        job: {
          title: "Backend Engineer",
          company: null,
          locations: [],
          remoteEligible: false,
          geoRestrictions: [],
          applicationUrl: "https://example.test/apply-2",
          sources: [
            { provider: "exa", url: "https://example.test/job-2" },
            { provider: "exa", url: "https://example.test/job-2b" },
          ],
        },
      },
    ],
    metadata: {
      status: "complete",
      providers: [
        {
          provider: "exa",
          status: "ok",
          plannedScopes: ["ats", "career-sites"],
          scopeStrategy: "per-scope",
        },
        {
          provider: "firecrawl",
          status: "ok",
        },
      ],
    },
  });
  assert.match(rendered, /Platform  Engineer/);
  assert.match(rendered, /remote/);
  assert.match(rendered, /geo: US, CA/);
  assert.match(rendered, /uncertain \(location\)/);
  assert.match(rendered, /uncertain$/m);
  assert.match(rendered, /https:\/\/example\.test\/job-1/);
  assert.match(rendered, /https:\/\/example\.test\/apply-2/);
  assert.doesNotMatch(rendered, /Mock fixture provider selected/);

  const gwList = formatGatewayProviderList(
    {
      principalId: "alpha",
      limits: { maxProviders: 8 },
      providers: [
        {
          id: "mock",
          category: "fixture",
          available: true,
          requiresConfig: false,
          fixture: true,
          operations: ["search"],
          capabilities: { pagination: true, filters: ["remote"] },
          quotaUnits: 0,
        },
        {
          id: "exa",
          category: "web-search",
          available: false,
          unavailableReason: "disabled",
          requiresConfig: false,
          fixture: false,
          operations: ["search"],
          quotaUnits: 1,
        },
        {
          id: "openai-compatible",
          category: "llm",
          available: true,
          requiresConfig: false,
          fixture: false,
          operations: ["expand"],
          allowedModels: ["gpt-4o-mini"],
          capabilities: { pagination: false, filters: [] },
          quotaUnits: 1,
        },
      ],
    },
    { providers: { mock: { enabled: true } } },
  );
  assert.equal(gwList.data.providers[0].enabled, true);
  assert.equal(gwList.data.providers[1].unavailableReason, "disabled");
  assert.deepEqual(gwList.data.providers[1].capabilities, {
    pagination: false,
    filters: [],
  });
  assert.deepEqual(gwList.data.providers[2].allowedModels, ["gpt-4o-mini"]);
  assert.match(gwList.text, /mock \(fixture\)/);
  assert.match(gwList.text, /unavailable/);
  assert.match(gwList.text, /models gpt-4o-mini/);
  assert.match(gwList.text, /pagination yes/);
  assert.match(gwList.text, /filters remote/);
  assert.match(gwList.text, /filters none/);

  const baseCatalog = [
    { id: "mock", enabled: true, ready: true, credentials: "not-needed" },
    { id: "exa", enabled: true, ready: true, credentials: "missing" },
  ];
  const makeSearchParams = (overrides) => ({
    values: { format: "json" },
    query: "Frontend",
    config: { profile: "quick" },
    assembled: { catalog: baseCatalog },
    executionConfig: { mode: "direct" },
    json: true,
    signal: new AbortController().signal,
    emit: () => {},
    ...overrides,
  });

  await assert.rejects(
    () =>
      runSearchCommand(
        makeSearchParams({ values: { providers: "mock,exa", format: "json" } }),
      ),
    (err) =>
      err instanceof InputError &&
      err.message === "Invalid profile provider selection.",
  );

  await assert.rejects(
    () =>
      runSearchCommand(
        makeSearchParams({
          executionConfig: { mode: "gateway" },
          assembled: {
            catalog: baseCatalog,
            gatewayClient: {
              capabilities: async () => ({
                allowedProfiles: [],
                providers: [],
              }),
            },
          },
        }),
      ),
    (err) =>
      err instanceof InputError &&
      err.message === "Profile unavailable for Gateway principal.",
  );

  await assert.rejects(
    () =>
      runSearchCommand(
        makeSearchParams({
          values: { providers: "exa", format: "json" },
          executionConfig: { mode: "gateway" },
          assembled: {
            catalog: baseCatalog,
            gatewayClient: {
              capabilities: async () => ({
                allowedProfiles: ["quick"],
                providers: [
                  { id: "mock", available: true, operations: ["search"] },
                  { id: "exa", available: false, operations: ["search"] },
                ],
              }),
            },
          },
        }),
      ),
    (err) =>
      err instanceof InputError &&
      err.message === "Unauthorized profile provider.",
  );

  await assert.rejects(
    () =>
      runSearchCommand(
        makeSearchParams({
          executionConfig: { mode: "gateway" },
          assembled: {
            catalog: baseCatalog,
            gatewayClient: {
              capabilities: async () => ({
                allowedProfiles: ["quick"],
                providers: [
                  { id: "mock", available: false, operations: ["search"] },
                ],
              }),
            },
          },
        }),
      ),
    (err) =>
      err instanceof InputError &&
      err.message === "Invalid profile provider selection.",
  );
});
