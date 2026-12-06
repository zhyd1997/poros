import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createMockProvider } from "@workspace/providers";

const bin = fileURLToPath(new URL("../bin/poros", import.meta.url));
const GATEWAY_TOKEN = "pgw_cli_test_token_0123456789abcdef";

function workspace(t, config) {
  const dir = mkdtempSync(join(tmpdir(), "poros-cli-gw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (config !== undefined) {
    writeFileSync(join(dir, "poros.json"), JSON.stringify(config));
  }
  return dir;
}

function runCli(dir, args, envOverrides = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.EXA_API_KEY;
  delete cleanEnv.FIRECRAWL_API_KEY;
  delete cleanEnv.JOBSPIPE_API_KEY;
  delete cleanEnv.POROS_EXECUTION_MODE;
  delete cleanEnv.POROS_GATEWAY_URL;
  delete cleanEnv.POROS_GATEWAY_TOKEN;
  delete cleanEnv.POROS_GATEWAY_ALLOW_INSECURE_LOCAL;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: dir,
      env: { ...cleanEnv, ...envOverrides },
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
      reject(new Error("CLI subprocess timed out"));
    }, 10_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test("gateway mode validates configuration strictly and never falls back to direct mode", async (t) => {
  const dir = workspace(t, {
    schemaVersion: 1,
    providers: { mock: { enabled: true } },
    request: { query: "Frontend" },
  });

  // Missing POROS_GATEWAY_URL
  const missingUrl = await runCli(dir, ["search", "--format=json"], {
    POROS_EXECUTION_MODE: "gateway",
    POROS_GATEWAY_TOKEN: GATEWAY_TOKEN,
    EXA_API_KEY: "should-not-trigger-direct-fallback",
  });
  assert.equal(missingUrl.code, 2);
  assert.match(missingUrl.stderr, /POROS_GATEWAY_URL/);
  assert.ok(!missingUrl.stdout.includes(GATEWAY_TOKEN));
  assert.ok(!missingUrl.stderr.includes(GATEWAY_TOKEN));

  // Missing POROS_GATEWAY_TOKEN
  const missingToken = await runCli(dir, ["search", "--format=json"], {
    POROS_EXECUTION_MODE: "gateway",
    POROS_GATEWAY_URL: "https://gateway.example.com",
  });
  assert.equal(missingToken.code, 2);
  assert.match(missingToken.stderr, /POROS_GATEWAY_TOKEN/);

  // Remote plain HTTP rejected even with allowInsecureLocalhost
  const insecureRemote = await runCli(dir, ["search", "--format=json"], {
    POROS_EXECUTION_MODE: "gateway",
    POROS_GATEWAY_URL: "http://gateway.example.com",
    POROS_GATEWAY_TOKEN: GATEWAY_TOKEN,
    POROS_GATEWAY_ALLOW_INSECURE_LOCAL: "true",
  });
  assert.equal(insecureRemote.code, 2);
  assert.match(insecureRemote.stderr, /HTTPS/);

  // Loopback HTTP rejected unless POROS_GATEWAY_ALLOW_INSECURE_LOCAL=true
  const localWithoutOptIn = await runCli(dir, ["search", "--format=json"], {
    POROS_EXECUTION_MODE: "gateway",
    POROS_GATEWAY_URL: "http://127.0.0.1:8787",
    POROS_GATEWAY_TOKEN: GATEWAY_TOKEN,
  });
  assert.equal(localWithoutOptIn.code, 2);
  assert.match(localWithoutOptIn.stderr, /POROS_GATEWAY_ALLOW_INSECURE_LOCAL/);

  // Invalid execution mode rejected
  const badMode = await runCli(dir, ["search", "--format=json"], {
    POROS_EXECUTION_MODE: "hybrid",
  });
  assert.equal(badMode.code, 2);

  // Offline config validate works in gateway mode without network calls
  const validated = await runCli(dir, ["config", "validate", "--format=json"], {
    POROS_EXECUTION_MODE: "gateway",
    POROS_GATEWAY_URL: "https://gateway.example.com",
    POROS_GATEWAY_TOKEN: GATEWAY_TOKEN,
  });
  assert.equal(validated.code, 0, validated.stderr);
  const validatedBody = JSON.parse(validated.stdout);
  assert.equal(validatedBody.valid, true);
  assert.equal(validatedBody.executionMode, "gateway");
  assert.ok(!validated.stdout.includes(GATEWAY_TOKEN));
});

test("CLI gateway mode produces equivalent normalized results to direct mode without local provider keys and handles errors safely", async (t) => {
  const dir = workspace(t, {
    schemaVersion: 1,
    providers: { mock: { enabled: true } },
    request: { query: "Frontend" },
  });

  const mockProvider = createMockProvider({});
  const seenAuthHeaders = [];
  let forceRedirect = false;

  const server = createServer(async (req, res) => {
    seenAuthHeaders.push(req.headers.authorization ?? "");
    if (forceRedirect) {
      res.writeHead(302, { Location: "https://evil.invalid/steal" });
      res.end();
      return;
    }
    if (req.headers.authorization !== "Bearer " + GATEWAY_TOKEN) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          requestId: "req-unauth",
          error: {
            code: "AUTHENTICATION_FAILED",
            message: "Authentication failed.",
            retryable: false,
          },
        }),
      );
      return;
    }

    if (req.method === "GET" && req.url === "/v1/capabilities") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          apiVersion: "v1",
          principalId: "cli-test-principal",
          providers: [
            {
              id: "mock",
              category: "fixture",
              operations: ["search"],
              capabilities: { pagination: true, filters: [] },
              available: true,
              requiresConfig: false,
              fixture: true,
              quotaUnits: { search: 1 },
            },
          ],
          limits: {
            maxRequestBodyBytes: 65536,
            maxResponseBodyBytes: 2097152,
            maxPageSize: 50,
            maxTimeoutMs: 10000,
          },
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/v1/providers/mock/execute") {
      let bodyText = "";
      for await (const chunk of req) {
        bodyText += chunk;
      }
      const parsed = JSON.parse(bodyText);
      const page = await mockProvider.searchPage(parsed.input.query, {
        cursor: parsed.input.cursor ?? null,
        limit: parsed.input.limit ?? 25,
        signal: new AbortController().signal,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          requestId: "req-mock-1",
          provider: "mock",
          operation: "search",
          data: page,
          metadata: { durationMs: 5, quotaUnits: 1 },
        }),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        requestId: "req-404",
        error: {
          code: "INVALID_REQUEST",
          message: "Not found.",
          retryable: false,
        },
      }),
    );
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Direct execution
  const directRun = await runCli(dir, [
    "search",
    "Frontend",
    "--providers",
    "mock",
    "--format=json",
  ]);
  assert.equal(directRun.code, 0, directRun.stderr);
  const directJson = JSON.parse(directRun.stdout);

  // 2. Gateway execution (same command, zero upstream provider keys in env)
  const gatewayEnv = {
    POROS_EXECUTION_MODE: "gateway",
    POROS_GATEWAY_URL: baseUrl,
    POROS_GATEWAY_TOKEN: GATEWAY_TOKEN,
    POROS_GATEWAY_ALLOW_INSECURE_LOCAL: "true",
  };
  const gatewayRun = await runCli(
    dir,
    ["search", "Frontend", "--providers", "mock", "--format=json"],
    gatewayEnv,
  );
  assert.equal(gatewayRun.code, 0, gatewayRun.stderr);
  assert.ok(!gatewayRun.stdout.includes(GATEWAY_TOKEN));
  assert.ok(!gatewayRun.stderr.includes(GATEWAY_TOKEN));
  const gatewayJson = JSON.parse(gatewayRun.stdout);

  // Exact normalized result parity between Direct and Gateway modes
  assert.deepEqual(gatewayJson.opportunities, directJson.opportunities);
  assert.equal(gatewayJson.metadata.status, directJson.metadata.status);
  assert.deepEqual(gatewayJson.metadata.counts, directJson.metadata.counts);

  // 3. `poros providers list` in Gateway mode queries /v1/capabilities
  const listRun = await runCli(
    dir,
    ["providers", "list", "--format=json"],
    gatewayEnv,
  );
  assert.equal(listRun.code, 0, listRun.stderr);
  const listJson = JSON.parse(listRun.stdout);
  assert.equal(listJson.executionMode, "gateway");
  assert.equal(listJson.principalId, "cli-test-principal");
  assert.deepEqual(
    listJson.providers.map((p) => p.id),
    ["mock"],
  );

  // 4. Redirect from Gateway fails safely without falling back to direct mode
  forceRedirect = true;
  const redirectRun = await runCli(
    dir,
    ["search", "Frontend", "--providers", "mock", "--format=json"],
    gatewayEnv,
  );
  assert.equal(redirectRun.code, 4);
  const redirectJson = JSON.parse(redirectRun.stdout);
  assert.equal(redirectJson.metadata.status, "failed");
  assert.equal(redirectJson.opportunities.length, 0);
  assert.ok(!redirectRun.stdout.includes(GATEWAY_TOKEN));
  assert.ok(!redirectRun.stderr.includes(GATEWAY_TOKEN));

  // 5. Invalid Gateway token fails safely (exit 4, never falls back to direct mode)
  forceRedirect = false;
  const badTokenRun = await runCli(
    dir,
    ["search", "Frontend", "--providers", "mock", "--format=json"],
    {
      ...gatewayEnv,
      POROS_GATEWAY_TOKEN: "pgw_wrong_token_0123456789abcdef",
    },
  );
  assert.equal(badTokenRun.code, 4);
  const badTokenJson = JSON.parse(badTokenRun.stdout);
  assert.equal(badTokenJson.metadata.status, "failed");
  assert.equal(badTokenJson.metadata.providers[0].stopReason, "unauthorized");
  assert.ok(seenAuthHeaders.length >= 3);
});
