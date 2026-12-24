import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bin, env, secret, workspace, json } from "./cli-helpers.mjs";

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
