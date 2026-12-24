import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "./branch-coverage-helpers.mjs";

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
