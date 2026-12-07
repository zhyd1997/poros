#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { unstable_startWorker } from "wrangler";

const gatewayDir = fileURLToPath(new URL("../../gateway", import.meta.url));
const mcpWorkerDir = fileURLToPath(new URL("..", import.meta.url));
const mcpBin = fileURLToPath(
  new URL("../../mcp/bin/poros-mcp", import.meta.url),
);
const cliBin = fileURLToPath(new URL("../../cli/bin/poros", import.meta.url));

const tokenAlpha = "pgw_e2e_v03_alpha_token_0123456789";
const tokenAlphaHash = createHash("sha256")
  .update(tokenAlpha, "utf8")
  .digest("hex");
const tokenBeta = "pgw_e2e_v03_beta_token_9876543210";
const tokenBetaHash = createHash("sha256")
  .update(tokenBeta, "utf8")
  .digest("hex");

function runCliJson(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliBin, ...args], {
      env,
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

const principalsJson = JSON.stringify({
  schemaVersion: 1,
  principals: [
    {
      id: "e2e-alpha",
      enabled: true,
      tokenSha256: tokenAlphaHash,
      allowedProviders: ["mock"],
      allowedOperations: ["search"],
      rateLimitTier: "standard",
      dailyQuotaUnits: 3,
    },
    {
      id: "e2e-beta",
      enabled: true,
      tokenSha256: tokenBetaHash,
      allowedProviders: ["greenhouse"],
      allowedOperations: ["search"],
      rateLimitTier: "restricted",
      dailyQuotaUnits: 2,
    },
  ],
});

let gatewayWorker;
let mcpWorker;
let stdioClient;
let httpClient;

try {
  // 1. Start real local Trusted Gateway Cloudflare Worker (DO quota + Auth + Mock Provider)
  gatewayWorker = await unstable_startWorker({
    config: `${gatewayDir}/wrangler.jsonc`,
    dev: {
      persist: false,
      logLevel: "error",
      server: { port: 0 },
      inspector: false,
    },
    bindings: {
      GATEWAY_ENV: { type: "plain_text", value: "local" },
      GATEWAY_ENABLE_MOCK_PROVIDER: { type: "plain_text", value: "true" },
      GATEWAY_PRINCIPALS_JSON: { type: "plain_text", value: principalsJson },
    },
  });
  const gatewayUrl = (await gatewayWorker.url).origin;

  // 2. Start real local Remote MCP Cloudflare Worker pointed at the local Gateway Worker
  mcpWorker = await unstable_startWorker({
    config: `${mcpWorkerDir}/wrangler.jsonc`,
    dev: {
      persist: false,
      logLevel: "error",
      server: { port: 0 },
      inspector: false,
    },
    bindings: {
      MCP_ENV: { type: "plain_text", value: "local" },
      MCP_GATEWAY_URL: { type: "plain_text", value: gatewayUrl },
      MCP_GATEWAY_ALLOW_INSECURE_LOCAL: { type: "plain_text", value: "true" },
      MCP_ALLOWED_ORIGINS: { type: "plain_text", value: "" },
    },
  });
  const mcpUrl = `${(await mcpWorker.url).origin}/mcp`;

  const cleanEnv = { ...process.env };
  delete cleanEnv.POROS_EXECUTION_MODE;
  delete cleanEnv.POROS_GATEWAY_URL;
  delete cleanEnv.POROS_GATEWAY_TOKEN;
  delete cleanEnv.POROS_GATEWAY_ALLOW_INSECURE_LOCAL;
  delete cleanEnv.EXA_API_KEY;

  // 3. Baseline CLI Direct & CLI Gateway results
  const cliDirect = await runCliJson(
    ["search", "Frontend", "--providers", "mock", "--format=json"],
    cleanEnv,
  );
  assert.equal(cliDirect.code, 0, cliDirect.stderr);
  const directJson = JSON.parse(cliDirect.stdout);

  const cliGateway = await runCliJson(
    ["search", "Frontend", "--providers", "mock", "--format=json"],
    {
      ...cleanEnv,
      POROS_EXECUTION_MODE: "gateway",
      POROS_GATEWAY_URL: gatewayUrl,
      POROS_GATEWAY_TOKEN: tokenAlpha,
      POROS_GATEWAY_ALLOW_INSECURE_LOCAL: "true",
    },
  );
  assert.equal(cliGateway.code, 0, cliGateway.stderr);
  const cliGatewayJson = JSON.parse(cliGateway.stdout);
  assert.deepEqual(cliGatewayJson.opportunities, directJson.opportunities);

  // 4. End-to-End stdio MCP -> AgentRuntime -> GatewayClient -> Local Gateway Worker -> Fixture Provider
  const stdioTransport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    env: {
      ...cleanEnv,
      POROS_EXECUTION_MODE: "gateway",
      POROS_GATEWAY_URL: gatewayUrl,
      POROS_GATEWAY_TOKEN: tokenAlpha,
      POROS_GATEWAY_ALLOW_INSECURE_LOCAL: "true",
    },
    stderr: "pipe",
  });
  stdioClient = new Client({ name: "e2e-stdio-client", version: "0.3.0" });
  await stdioClient.connect(stdioTransport);

  const stdioList = await stdioClient.callTool({
    name: "poros_list_providers",
    arguments: {},
  });
  assert.notEqual(stdioList.isError, true);
  assert.equal(stdioList.structuredContent.principalId, "e2e-alpha");

  const stdioSearch = await stdioClient.callTool({
    name: "poros_search",
    arguments: { query: "Frontend", providers: ["mock"] },
  });
  assert.notEqual(stdioSearch.isError, true);
  assert.ok(!JSON.stringify(stdioSearch).includes(tokenAlpha));
  assert.deepEqual(
    stdioSearch.structuredContent.opportunities,
    directJson.opportunities,
  );
  assert.deepEqual(
    stdioSearch.structuredContent.metadata.counts,
    directJson.metadata.counts,
  );

  // 5. End-to-End Remote Streamable HTTP MCP Worker -> AgentRuntime -> GatewayClient -> Local Gateway Worker
  const httpTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
      },
    },
  });
  httpClient = new Client({ name: "e2e-http-client", version: "0.3.0" });
  await httpClient.connect(httpTransport);

  const httpSearch = await httpClient.callTool({
    name: "poros_search",
    arguments: { query: "Frontend", providers: ["mock"] },
  });
  assert.notEqual(httpSearch.isError, true);
  assert.ok(!JSON.stringify(httpSearch).includes(tokenAlpha));
  assert.deepEqual(
    httpSearch.structuredContent.opportunities,
    directJson.opportunities,
  );
  assert.deepEqual(
    httpSearch.structuredContent.metadata.counts,
    directJson.metadata.counts,
  );

  // 6. Verify 4th Gateway search under e2e-alpha hits DO dailyQuotaUnits (3)
  const quotaHit = await httpClient.callTool({
    name: "poros_search",
    arguments: { query: "Frontend", providers: ["mock"] },
  });
  assert.equal(quotaHit.structuredContent.metadata.status, "failed");
  assert.equal(quotaHit.structuredContent.errors[0]?.code, "rate-limited");

  // 7. Verify Principal Beta cannot invoke 'mock' through Remote MCP Worker
  const betaTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${tokenBeta}`,
      },
    },
  });
  const betaClient = new Client({ name: "e2e-beta-client", version: "0.3.0" });
  try {
    await betaClient.connect(betaTransport);
    const betaValidate = await betaClient.callTool({
      name: "poros_validate_request",
      arguments: { query: "Frontend", providers: ["mock"] },
    });
    assert.equal(betaValidate.structuredContent.valid, false);
    assert.ok(
      betaValidate.structuredContent.issues.some(
        (i) => i.scope === "gateway" && i.code === "provider-unauthorized",
      ),
    );
  } finally {
    await betaClient.close().catch(() => {});
  }

  console.log(
    "PASS: CLI Direct == CLI Gateway == Stdio MCP == Remote Streamable HTTP MCP Worker -> Local Gateway Worker (Auth, Authz, DO Quota, Mock Fixture) -> Poros Core E2E parity verified.",
  );
} finally {
  if (httpClient) await httpClient.close().catch(() => {});
  if (stdioClient) await stdioClient.close().catch(() => {});
  if (mcpWorker) await mcpWorker.dispose();
  if (gatewayWorker) await gatewayWorker.dispose();
}
