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
