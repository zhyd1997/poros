#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const gatewayDir = fileURLToPath(new URL("..", import.meta.url));
const cliBin = fileURLToPath(new URL("../../cli/bin/poros", import.meta.url));
const token = "pgw_local_worker_e2e_token_0123456789";
const tokenSha256 = createHash("sha256").update(token, "utf8").digest("hex");

function runCliAsync(cwd, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliBin, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("CLI E2E subprocess timed out"));
    }, 15_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

const principalsJson = JSON.stringify({
  schemaVersion: 1,
  principals: [
    {
      id: "e2e-cli-agent",
      enabled: true,
      tokenSha256,
      allowedProviders: ["mock"],
      allowedOperations: ["search"],
      rateLimitTier: "standard",
      dailyQuotaUnits: 2,
    },
  ],
});

const workDir = mkdtempSync(join(tmpdir(), "poros-e2e-cli-worker-"));
let worker;
try {
  worker = await unstable_startWorker({
    config: join(gatewayDir, "wrangler.jsonc"),
    dev: {
      persist: false,
      logLevel: "error",
    },
    bindings: {
      GATEWAY_ENV: { type: "plain_text", value: "local" },
      GATEWAY_ENABLE_MOCK_PROVIDER: { type: "plain_text", value: "true" },
      GATEWAY_PRINCIPALS_JSON: { type: "plain_text", value: principalsJson },
    },
  });

  const url = await worker.url;
  const gatewayUrl = url.origin;

  const cleanEnv = { ...process.env };
  delete cleanEnv.EXA_API_KEY;
  delete cleanEnv.FIRECRAWL_API_KEY;
  delete cleanEnv.JOBSPIPE_API_KEY;
  delete cleanEnv.POROS_EXECUTION_MODE;
  delete cleanEnv.POROS_GATEWAY_URL;
  delete cleanEnv.POROS_GATEWAY_TOKEN;
  delete cleanEnv.POROS_GATEWAY_ALLOW_INSECURE_LOCAL;

  // 1. Direct CLI execution
  const direct = await runCliAsync(
    workDir,
    ["search", "Frontend", "--providers", "mock", "--format=json"],
    cleanEnv,
  );
  assert.equal(direct.status, 0, direct.stderr);
  const directJson = JSON.parse(direct.stdout);

  // 2. Gateway CLI execution against real local Cloudflare Worker (Auth + Authz + DO Quota + Mock Provider)
  const gatewayEnv = {
    ...cleanEnv,
    POROS_EXECUTION_MODE: "gateway",
    POROS_GATEWAY_URL: gatewayUrl,
    POROS_GATEWAY_TOKEN: token,
    POROS_GATEWAY_ALLOW_INSECURE_LOCAL: "true",
  };
  const gateway = await runCliAsync(
    workDir,
    ["search", "Frontend", "--providers", "mock", "--format=json"],
    gatewayEnv,
  );
  assert.equal(gateway.status, 0, gateway.stderr);
  assert.ok(!gateway.stdout.includes(token));
  assert.ok(!gateway.stderr.includes(token));
  const gatewayJson = JSON.parse(gateway.stdout);

  // Exact Direct vs Gateway result parity
  assert.deepEqual(gatewayJson.opportunities, directJson.opportunities);
  assert.equal(gatewayJson.metadata.status, "complete");
  assert.deepEqual(gatewayJson.metadata.counts, directJson.metadata.counts);

  // 3. `poros providers list` against local Worker
  const listed = await runCliAsync(
    workDir,
    ["providers", "list", "--format=json"],
    gatewayEnv,
  );
  assert.equal(listed.status, 0, listed.stderr);
  const listedJson = JSON.parse(listed.stdout);
  assert.equal(listedJson.executionMode, "gateway");
  assert.equal(listedJson.principalId, "e2e-cli-agent");
  assert.deepEqual(
    listedJson.providers.map((p) => p.id),
    ["mock"],
  );

  // 4. Exhaust daily quota (limit = 2; search 1 used 1 unit, search 2 uses 2nd unit, search 3 hits 429 QUOTA_EXCEEDED)
  const secondSearch = await runCliAsync(
    workDir,
    ["search", "Frontend", "--providers", "mock", "--format=json"],
    gatewayEnv,
  );
  assert.equal(secondSearch.status, 0, secondSearch.stderr);

  const thirdSearch = await runCliAsync(
    workDir,
    ["search", "Frontend", "--providers", "mock", "--format=json"],
    gatewayEnv,
  );
  assert.equal(thirdSearch.status, 4);
  const thirdJson = JSON.parse(thirdSearch.stdout);
  assert.equal(thirdJson.metadata.status, "failed");
  assert.ok(
    thirdJson.errors.some(
      (e) => e.provider === "mock" && e.code === "rate-limited",
    ),
  );

  console.log(
    "PASS: CLI -> GatewayClient -> Local Cloudflare Worker (Auth, Authz, DO Quota, Mock Provider) -> Poros Core E2E verified.",
  );
} finally {
  if (worker) {
    await worker.dispose();
  }
  rmSync(workDir, { recursive: true, force: true });
}
