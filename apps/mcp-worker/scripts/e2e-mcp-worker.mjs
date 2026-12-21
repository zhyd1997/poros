#!/usr/bin/env node
import { createServer } from "node:net";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { unstable_readConfig, unstable_startWorker } from "wrangler";
import {
  parseMcpRpcResponse,
  runProductionSmokeTest,
} from "./smoke-production.mjs";
import {
  browserSubmit,
  rejectProgrammatic,
  runProbeSuite,
} from "./oauth-consent-browser.mjs";

const gatewayDir = fileURLToPath(new URL("../../gateway", import.meta.url));
const mcpWorkerDir = fileURLToPath(new URL("..", import.meta.url));
const mcpBin = fileURLToPath(
  new URL("../../mcp-local/bin/poros-mcp", import.meta.url),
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
const tokenGamma = "pgw_e2e_v032_gamma_token_1357924680";
const tokenGammaHash = createHash("sha256")
  .update(tokenGamma, "utf8")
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

// 0. Verify effective Wrangler production configuration for apps/mcp-worker
const prodMcpConfig = unstable_readConfig({
  config: `${mcpWorkerDir}/wrangler.jsonc`,
  env: "production",
});
assert.ok(
  prodMcpConfig.compatibility_flags.includes("global_fetch_strictly_public"),
  "Effective production config must include global_fetch_strictly_public",
);
assert.equal(prodMcpConfig.vars.MCP_GATEWAY_TRANSPORT, "service-binding");
assert.ok(
  prodMcpConfig.services.some(
    (s) => s.binding === "GATEWAY" && s.service === "poros-gateway-production",
  ),
  "Effective production config must bind GATEWAY to poros-gateway-production",
);

// Verify smoke helper JSON & SSE response parsing
{
  const jsonParsed = await parseMcpRpcResponse(
    new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
      {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      },
    ),
  );
  assert.equal(jsonParsed.framing, "json");
  assert.equal(jsonParsed.messages[0]?.id, 1);

  const sseParsed = await parseMcpRpcResponse(
    new Response(
      'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}\n\n',
      {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      },
    ),
  );
  assert.equal(sseParsed.framing, "sse");
  assert.equal(sseParsed.messages[0]?.result?.protocolVersion, "2025-06-18");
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
    {
      id: "e2e-gamma-sb",
      enabled: true,
      tokenSha256: tokenGammaHash,
      allowedProviders: ["mock"],
      allowedOperations: ["search"],
      rateLimitTier: "standard",
      dailyQuotaUnits: 3,
    },
  ],
});

const registryDir = mkdtempSync(join(tmpdir(), "poros-wrangler-registry-"));

let gatewayWorker;
let mcpHttpWorker;
let mcpServiceBindingWorker;
let mcpMissingBindingWorker;
let stdioClient;
let httpClient;
let sbClient;

try {
  // 1. Start real local Trusted Gateway Cloudflare Worker (DO quota + Auth + Mock Provider)
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const signingKey = JSON.stringify(keys.privateKey.export({ format: "jwk" }));
  const verificationKeys = JSON.stringify({
    fixture: keys.publicKey.export({ format: "jwk" }),
  });
  gatewayWorker = await unstable_startWorker({
    config: `${gatewayDir}/wrangler.jsonc`,
    dev: {
      persist: false,
      logLevel: "error",
      server: { port: 0 },
      inspector: false,
      registry: registryDir,
    },
    bindings: {
      GATEWAY_ENV: { type: "plain_text", value: "local" },
      GATEWAY_ENABLE_MOCK_PROVIDER: { type: "plain_text", value: "true" },
      GATEWAY_DELEGATION_KEYS: { type: "plain_text", value: verificationKeys },
      GATEWAY_DELEGATION_AUDIENCE: {
        type: "plain_text",
        value: "poros-fixture-gateway",
      },
      GATEWAY_DELEGATION_ISSUER: {
        type: "plain_text",
        value: `http://127.0.0.1:${port}`,
      },
      GATEWAY_PRINCIPALS_JSON: { type: "plain_text", value: principalsJson },
    },
  });
  const gatewayUrl = (await gatewayWorker.url).origin;

  // 2. Start real local Remote MCP Worker using portable HTTP transport
  mcpHttpWorker = await unstable_startWorker({
    config: `${mcpWorkerDir}/wrangler.jsonc`,
    dev: {
      persist: false,
      logLevel: "error",
      server: { port: 0 },
      inspector: false,
      registry: registryDir,
    },
    bindings: {
      MCP_ENV: { type: "plain_text", value: "local" },
      MCP_GATEWAY_TRANSPORT: { type: "plain_text", value: "http" },
      MCP_GATEWAY_URL: { type: "plain_text", value: gatewayUrl },
      MCP_GATEWAY_ALLOW_INSECURE_LOCAL: { type: "plain_text", value: "true" },
      MCP_ALLOWED_ORIGINS: { type: "plain_text", value: "" },
    },
  });
  const mcpHttpUrl = `${(await mcpHttpWorker.url).origin}/mcp`;

  // 3. Start real local Remote MCP Worker using native Cloudflare Service Binding (no MCP_GATEWAY_URL!)
  mcpServiceBindingWorker = await unstable_startWorker({
    config: `${mcpWorkerDir}/wrangler.jsonc`,
    name: "poros-mcp-worker-sb-e2e",
    dev: {
      persist: false,
      logLevel: "error",
      server: { port },
      inspector: false,
      registry: registryDir,
    },
    bindings: {
      MCP_ENV: { type: "plain_text", value: "local" },
      MCP_OAUTH_ISSUER: {
        type: "plain_text",
        value: `http://127.0.0.1:${port}`,
      },
      MCP_AUTH_MODE: { type: "plain_text", value: "hybrid" },
      MCP_LEGACY_TOKEN_DIGESTS: {
        type: "plain_text",
        value: [tokenAlphaHash, tokenBetaHash, tokenGammaHash].join(","),
      },
      MCP_DELEGATION_PRIVATE_JWK: { type: "plain_text", value: signingKey },
      MCP_DELEGATION_KID: { type: "plain_text", value: "fixture" },
      MCP_DELEGATION_AUDIENCE: {
        type: "plain_text",
        value: "poros-fixture-gateway",
      },
      MCP_GATEWAY_TRANSPORT: { type: "plain_text", value: "service-binding" },
      MCP_GATEWAY_URL: { type: "plain_text", value: "" },
      MCP_GATEWAY_ALLOW_INSECURE_LOCAL: { type: "plain_text", value: "false" },
      MCP_ALLOWED_ORIGINS: { type: "plain_text", value: "" },
      GATEWAY: { type: "service", service: "poros-gateway" },
    },
  });
  const mcpSbOrigin = (await mcpServiceBindingWorker.url).origin;
  const mcpSbUrl = `${mcpSbOrigin}/mcp`;

  // 4. Start a misconfigured Service Binding Worker (missing GATEWAY binding) to verify fail-closed
  mcpMissingBindingWorker = await unstable_startWorker({
    config: `${mcpWorkerDir}/wrangler.jsonc`,
    name: "poros-mcp-worker-missing-sb-e2e",
    dev: {
      persist: false,
      logLevel: "error",
      server: { port: 0 },
      inspector: false,
      registry: registryDir,
    },
    bindings: {
      MCP_ENV: { type: "plain_text", value: "production" },
      MCP_GATEWAY_TRANSPORT: { type: "plain_text", value: "service-binding" },
      MCP_GATEWAY_URL: {
        type: "plain_text",
        value: "https://gateway.example.com",
      },
      MCP_GATEWAY_ALLOW_INSECURE_LOCAL: { type: "plain_text", value: "false" },
      MCP_ALLOWED_ORIGINS: { type: "plain_text", value: "" },
    },
  });
  const missingSbRes = await mcpMissingBindingWorker.fetch(
    "https://mcp.local/mcp",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenGamma}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
  );
  assert.equal(missingSbRes.status, 503);
  const missingSbJson = await missingSbRes.json();
  assert.equal(missingSbJson.error.code, "GATEWAY_UNAVAILABLE");

  const cleanEnv = { ...process.env };
  delete cleanEnv.POROS_EXECUTION_MODE;
  delete cleanEnv.POROS_GATEWAY_URL;
  delete cleanEnv.POROS_GATEWAY_TOKEN;
  delete cleanEnv.POROS_GATEWAY_ALLOW_INSECURE_LOCAL;
  delete cleanEnv.EXA_API_KEY;

  // 5. Baseline CLI Direct & CLI Gateway results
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

  // 6. End-to-End stdio MCP -> AgentRuntime -> GatewayClient -> Local Gateway Worker -> Fixture Provider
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
  stdioClient = new Client({ name: "e2e-stdio-client", version: "0.3.2" });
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

  // 7. End-to-End Remote Streamable HTTP MCP Worker (HTTP transport) -> Local Gateway Worker
  const httpTransport = new StreamableHTTPClientTransport(new URL(mcpHttpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
      },
    },
  });
  httpClient = new Client({ name: "e2e-http-client", version: "0.3.2" });
  console.log("Checking portable HTTP transport locally");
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

  // 8. Verify 4th Gateway search under e2e-alpha hits DO dailyQuotaUnits (3)
  const quotaHit = await httpClient.callTool({
    name: "poros_search",
    arguments: { query: "Frontend", providers: ["mock"] },
  });
  assert.equal(quotaHit.structuredContent.metadata.status, "failed");
  assert.equal(quotaHit.structuredContent.errors[0]?.code, "rate-limited");

  // 9. End-to-End Remote Streamable HTTP MCP Worker (REAL Service Binding) -> Local Gateway Worker
  const sbTransport = new StreamableHTTPClientTransport(new URL(mcpSbUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${tokenGamma}`,
      },
    },
  });
  sbClient = new Client({ name: "e2e-sb-client", version: "0.3.2" });
  console.log("Checking legacy Service Binding");
  await sbClient.connect(sbTransport);

  const sbList = await sbClient.callTool({
    name: "poros_list_providers",
    arguments: {},
  });
  assert.notEqual(sbList.isError, true);
  assert.equal(sbList.structuredContent.principalId, "e2e-gamma-sb");

  const sbSearch = await sbClient.callTool({
    name: "poros_search",
    arguments: { query: "Frontend", providers: ["mock"] },
  });
  assert.notEqual(sbSearch.isError, true);
  assert.ok(!JSON.stringify(sbSearch).includes(tokenGamma));
  assert.deepEqual(
    sbSearch.structuredContent.opportunities,
    directJson.opportunities,
  );
  assert.deepEqual(
    sbSearch.structuredContent.metadata.counts,
    directJson.metadata.counts,
  );

  // Dynamic registration, interactive consent and an SDK search through the Gateway Service Binding.
  console.log("Checking browser OAuth consent Origin behavior");
  await runProbeSuite();
  const origin = `http://127.0.0.1:${port}`;
  const redirect = "https://agent.example/callback";
  const registration = await fetch(origin + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Poros local integration",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const verifier = "v".repeat(48);
  const query = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    response_type: "code",
    resource: origin + "/mcp",
    scope: "poros:read poros:search",
    state: "sdk-fixture",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const authorizeUrl = origin + "/authorize?" + query;
  const consentPage = await fetch(authorizeUrl);
  assert.equal(consentPage.headers.get("referrer-policy"), "same-origin");
  const denied = await browserSubmit(authorizeUrl, { decision: "deny" });
  assert.match(denied.href, /error=access_denied/);
  const nullOrigin = await rejectProgrammatic(
    authorizeUrl,
    { decision: "approve", credential: tokenGamma },
    "null",
  );
  assert.equal(nullOrigin.status, 403);
  assert.equal((await nullOrigin.json()).error.code, "ORIGIN_NOT_ALLOWED");
  const crossOrigin = await rejectProgrammatic(
    authorizeUrl,
    { decision: "approve", credential: tokenGamma },
    "https://other.example",
  );
  assert.equal(crossOrigin.status, 403);
  assert.equal((await crossOrigin.json()).error.code, "ORIGIN_NOT_ALLOWED");
  const approved = await browserSubmit(authorizeUrl, {
    decision: "approve",
    credential: tokenGamma,
  });
  const code = new URL(approved.href).searchParams.get("code");
  assert.ok(code, `browser approve missing code in ${approved.href}`);
  const exchange = await fetch(origin + "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id,
      code,
      grant_type: "authorization_code",
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: origin + "/mcp",
    }),
  });
  assert.equal(exchange.status, 200);
  const { access_token } = await exchange.json();
  const oauthClient = new Client({
    name: "poros-oauth-integration",
    version: "1",
  });
  try {
    console.log("Checking signed OAuth delegation");
    await oauthClient.connect(
      new StreamableHTTPClientTransport(new URL(mcpSbUrl), {
        requestInit: { headers: { Authorization: "Bearer " + access_token } },
      }),
    );
    const tools = await oauthClient.listTools();
    assert.ok(tools.tools.some((t) => t.name === "poros_search"));
    const found = await oauthClient.callTool({
      name: "poros_search",
      arguments: { query: "Frontend", profile: "quick" },
    });
    assert.equal(found.isError ?? false, false);
    assert.ok(found.structuredContent.opportunities.length);
  } finally {
    await oauthClient.close();
  }

  // 10. Verify Principal Beta cannot invoke 'mock' through Service Binding MCP Worker
  const betaTransport = new StreamableHTTPClientTransport(new URL(mcpSbUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${tokenBeta}`,
      },
    },
  });
  const betaClient = new Client({ name: "e2e-beta-client", version: "0.3.2" });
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

  // 11. Run production smoke test script offline against local Service-Binding MCP Worker + Gateway Worker
  const smokeLogs = [];
  const defaultSmoke = await runProductionSmokeTest({
    env: {
      POROS_GATEWAY_URL: gatewayUrl,
      POROS_MCP_URL: mcpSbUrl,
      POROS_GATEWAY_TOKEN: tokenGamma,
      POROS_SMOKE_ALLOW_INSECURE_LOCAL: "true",
    },
    log: (line) => smokeLogs.push(line),
  });
  assert.equal(defaultSmoke.ok, true);
  assert.equal(
    defaultSmoke.results.find((r) => r.name === "mcp.tool.poros_search.opt_in")
      ?.status,
    "skipped",
  );
  assert.ok(!smokeLogs.join("\n").includes(tokenGamma));

  const optInSmoke = await runProductionSmokeTest({
    env: {
      POROS_GATEWAY_URL: gatewayUrl,
      POROS_MCP_URL: mcpSbUrl,
      POROS_GATEWAY_TOKEN: tokenGamma,
      POROS_SMOKE_ALLOW_INSECURE_LOCAL: "true",
      POROS_SMOKE_ENABLE_REAL_SEARCH: "true",
      POROS_SMOKE_SEARCH_PROVIDER: "mock",
      POROS_SMOKE_SEARCH_QUERY: "Frontend",
    },
    log: (line) => smokeLogs.push(line),
  });
  assert.equal(optInSmoke.ok, true);
  assert.equal(
    optInSmoke.results.find((r) => r.name === "mcp.tool.poros_search.opt_in")
      ?.status,
    "pass",
  );
  assert.ok(!smokeLogs.join("\n").includes(tokenGamma));

  console.log(
    "PASS: CLI Direct == CLI Gateway == Stdio MCP == Remote MCP (HTTP & Service Binding) -> Local Gateway Worker (Auth, Authz, DO Quota, Smoke Script, Mock Fixture) parity verified.",
  );
} finally {
  if (sbClient) await sbClient.close().catch(() => {});
  if (httpClient) await httpClient.close().catch(() => {});
  if (stdioClient) await stdioClient.close().catch(() => {});
  if (mcpMissingBindingWorker) await mcpMissingBindingWorker.dispose();
  if (mcpServiceBindingWorker) await mcpServiceBindingWorker.dispose();
  if (mcpHttpWorker) await mcpHttpWorker.dispose();
  if (gatewayWorker) await gatewayWorker.dispose();
  rmSync(registryDir, { recursive: true, force: true });
}
