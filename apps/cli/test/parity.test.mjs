import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createAgentRuntime } from "@workspace/agent-runtime";

const bin = fileURLToPath(new URL("../bin/poros", import.meta.url));

function runCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.POROS_EXECUTION_MODE;
    delete cleanEnv.POROS_GATEWAY_URL;
    delete cleanEnv.POROS_GATEWAY_TOKEN;
    delete cleanEnv.POROS_GATEWAY_ALLOW_INSECURE_LOCAL;
    delete cleanEnv.EXA_API_KEY;
    const child = spawn(process.execPath, [bin, ...args], {
      env: { ...cleanEnv, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("local CLI Direct preserves trusted Core limits above hosted MCP bounds and produces Core parity with AgentRuntime", async () => {
  const dir = await mkdtemp(join(tmpdir(), "poros-cli-parity-"));
  const cfgPath = join(dir, "poros.json");
  try {
    // Exceeds hosted MCP bounds (maxResults=100, requestBudget=5) but valid in local CLI Core limits.
    await writeFile(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        request: { query: "Frontend" },
        providers: { mock: { enabled: true } },
        execution: {
          maxResults: 200,
          requestBudget: 10,
          totalRequestBudget: 40,
        },
      }),
    );

    const cli = await runCli(["search", "--config", cfgPath, "--format=json"]);
    assert.equal(cli.code, 0, cli.stderr);
    const cliResult = JSON.parse(cli.stdout);

    const runtime = createAgentRuntime({
      executionConfig: { mode: "direct" },
      hostBounds: {
        maxResults: 200,
        maxRequestBudget: 10,
        maxTotalRequestBudget: 40,
      },
    });
    const runtimeResult = await runtime.search({
      query: "Frontend",
      providers: ["mock"],
      execution: {
        maxResults: 200,
        requestBudget: 10,
        totalRequestBudget: 40,
      },
    });

    assert.deepEqual(cliResult.opportunities, runtimeResult.opportunities);
    assert.deepEqual(cliResult.metadata.counts, runtimeResult.metadata.counts);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI direct-mode error output redacts configured provider credentials", async () => {
  const secretKey = "exa_super_secret_local_key_987654";
  const cli = await runCli(
    [
      "search",
      "Frontend",
      "--providers",
      `unknown-${secretKey}`,
      "--format=json",
    ],
    { EXA_API_KEY: secretKey },
  );
  assert.equal(cli.code, 2);
  assert.ok(!cli.stdout.includes(secretKey));
  assert.ok(!cli.stderr.includes(secretKey));
  assert.ok(
    cli.stdout.includes("[REDACTED]") || cli.stderr.includes("[REDACTED]"),
  );
});

test("CLI and MCP runtime share provider options, strict filtering, budgets and upstream totals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "poros-quality-"));
  const config = join(dir, "poros.json");
  const preload = join(dir, "offline.mjs");
  const options = {
    exa: { enrichment: { enabled: true } },
    jobspipe: { countryCodes: ["SG"], includeTotalResults: true },
  };
  const request = { query: "Frontend Engineer", filters: { remote: true } };
  const url = "https://boards.greenhouse.io/example/jobs/555";
  const env = {
    EXA_API_KEY: "offline-key-1",
    JOBSPIPE_API_KEY: "offline-key-2",
  };
  const fetchStub = async (endpoint, init) => {
    const body = JSON.parse(init.body);
    if (endpoint === "https://api.exa.ai/search")
      return Response.json({ results: [{ url, title: "Frontend Engineer" }] });
    if (endpoint === "https://api.exa.ai/contents" && body.summary)
      return Response.json({
        statuses: [{ id: url, status: "success" }],
        results: [{ url, summary: '{"remoteEligible":true}' }],
      });
    if (
      endpoint === "https://api.jobspipe.dev/v1/jobs/search" &&
      body.job_country_code_or[0] === "SG"
    )
      return Response.json({ data: [], metadata: { total_results: 0 } });
    throw new Error("Unexpected request");
  };
  try {
    await writeFile(
      preload,
      "const url=" +
        JSON.stringify(url) +
        ";globalThis.fetch=" +
        fetchStub.toString(),
    );
    await writeFile(
      config,
      JSON.stringify({
        schemaVersion: 1,
        request,
        providers: {
          exa: { enabled: true, options: options.exa },
          jobspipe: { enabled: true, options: options.jobspipe },
        },
      }),
    );
    const cli = await runCli(["search", "--format=json", "--config", config], {
      ...env,
      NODE_OPTIONS: "--import=" + preload,
    });
    assert.equal(cli.code, 0, cli.stderr);
    const result = JSON.parse(cli.stdout);
    const runtime = createAgentRuntime({
      executionConfig: { mode: "direct" },
      directEnv: env,
      providerDeps: { fetch: fetchStub },
    });
    const input = {
      ...request,
      providers: ["exa", "jobspipe"],
      providerOptions: options,
    };
    const validation = await runtime.validateRequest(input);
    assert.equal(validation.valid, true);
    assert.ok(
      validation.issues.some((i) => i.code === "optional-provider-requests"),
    );
    const mcp = await runtime.search(input);
    for (const r of [result, mcp]) {
      assert.equal(r.metadata.usage.requests, 3);
      assert.equal(
        r.opportunities[0].job.fieldStates.remoteEligible,
        "inferred",
      );
      assert.equal(
        r.metadata.providers.find((p) => p.provider === "jobspipe")
          .upstreamTotal,
        0,
      );
    }
    assert.deepEqual(result.metadata.counts, mcp.metadata.counts);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
