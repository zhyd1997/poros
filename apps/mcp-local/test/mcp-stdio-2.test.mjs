import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  mcpBin,
  trackChild,
  stopChild,
  cleanEnv,
  assertLocalAuth,
} from "./mcp-stdio-helpers.mjs";

test("stdio MCP defaults to gateway mode with zero silent Direct fallback and never leaks credentials", async () => {
  const secretToken = "pgw_stdio_super_secret_token_888888";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    env: cleanEnv(),
    stderr: "pipe",
  });
  let stderrOutput = "";
  transport.stderr?.on("data", (chunk) => {
    stderrOutput += String(chunk);
  });

  const client = new Client({
    name: "poros-unconfigured-client",
    version: "0.3.0",
  });
  try {
    await client.connect(transport);

    const caps = await client.callTool({
      name: "poros_get_capabilities",
      arguments: {},
    });
    assert.equal(caps.structuredContent.executionMode, "gateway");
    assertLocalAuth(caps, "bearer-token");

    // Search must fail cleanly without falling back to Direct/Mock
    const search = await client.callTool({
      name: "poros_search",
      arguments: { query: "Frontend", providers: ["mock"] },
    });
    assert.equal(search.isError, true);
    const errPayload = JSON.parse(search.content[0].text);
    assert.equal(errPayload.error.code, "CONFIGURATION_ERROR");
    assert.ok(errPayload.error.message.includes("no fallback"));
    assert.ok(stderrOutput.includes("Gateway configuration incomplete"));
  } finally {
    await client.close().catch(() => {});
  }

  // Verify token redaction on invalid Gateway response / unreachable Gateway
  const srv = createServer((req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        requestId: "req-auth-fail",
        error: {
          code: "AUTHENTICATION_FAILED",
          message: `Rejected token ${secretToken}`,
          retryable: false,
          source: "gateway",
          usage: { upstreamDispatched: false, requests: 0 },
        },
      }),
    );
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const address = srv.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const authTransport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    env: cleanEnv({
      POROS_EXECUTION_MODE: "gateway",
      POROS_GATEWAY_URL: `http://127.0.0.1:${port}`,
      POROS_GATEWAY_TOKEN: secretToken,
      POROS_GATEWAY_ALLOW_INSECURE_LOCAL: "true",
    }),
    stderr: "pipe",
  });
  let authStderr = "";
  authTransport.stderr?.on("data", (chunk) => {
    authStderr += String(chunk);
  });

  const authClient = new Client({
    name: "poros-auth-client",
    version: "0.3.0",
  });
  try {
    await authClient.connect(authTransport);
    const listRes = await authClient.callTool({
      name: "poros_list_providers",
      arguments: {},
    });
    assert.equal(listRes.isError, true);
    const text = listRes.content[0].text;
    assert.ok(!text.includes(secretToken));
    assert.ok(!authStderr.includes(secretToken));
    assert.equal(JSON.parse(text).error.code, "AUTHENTICATION_FAILED");
  } finally {
    await authClient.close().catch(() => {});
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("stdio MCP shuts down gracefully on SIGTERM and aborts in-flight gateway searches", async () => {
  let requestAborted = false;
  let notifyRequestReceived;
  const requestReceived = new Promise((resolve) => {
    notifyRequestReceived = resolve;
  });

  const slowGateway = createServer((req, res) => {
    notifyRequestReceived();
    req.on("close", () => {
      if (!res.writableEnded) requestAborted = true;
    });
    // Hold response open until client cancels
  });
  await new Promise((resolve) => slowGateway.listen(0, "127.0.0.1", resolve));
  const addr = slowGateway.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const child = spawn(process.execPath, [mcpBin], {
    env: cleanEnv({
      POROS_EXECUTION_MODE: "gateway",
      POROS_GATEWAY_URL: `http://127.0.0.1:${port}`,
      POROS_GATEWAY_TOKEN: "pgw_cancel_test_token_1234567890",
      POROS_GATEWAY_ALLOW_INSECURE_LOCAL: "true",
    }),
    stdio: ["pipe", "pipe", "pipe"],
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

  try {
    // Initialize over raw JSON-RPC stdio
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "raw-test", version: "1.0.0" },
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "poros_search",
          arguments: { query: "Frontend", providers: ["mock"] },
        },
      }) + "\n",
    );

    await requestReceived;
    child.kill("SIGTERM");

    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Shutdown timed out")),
        5000,
      );
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    assert.equal(exitCode, 0);
    assert.ok(stderr.includes("SIGTERM"));
    // Every line on stdout must be valid JSON-RPC (no stray logs)
    for (const line of stdout.trim().split("\n").filter(Boolean)) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.jsonrpc, "2.0");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(requestAborted, true);
  } finally {
    child.kill("SIGKILL");
    await new Promise((resolve) => slowGateway.close(resolve));
  }
});

test("stdio MCP exits with code 2 when execution mode is invalid", async () => {
  const tracked = trackChild(
    spawn(process.execPath, [mcpBin], {
      env: cleanEnv({ POROS_EXECUTION_MODE: "not-a-mode" }),
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  try {
    const { code } = await tracked.waitForClose(
      5000,
      "Invalid mode startup timed out",
    );
    assert.equal(code, 2);
    assert.match(tracked.stderr, /\[poros-mcp\].*Invalid POROS_EXECUTION_MODE/);
  } finally {
    await stopChild(tracked);
  }
});

test("stdio MCP reports transport errors for malformed JSON-RPC input", async () => {
  const tracked = trackChild(
    spawn(process.execPath, [mcpBin], {
      env: cleanEnv({ POROS_EXECUTION_MODE: "fixture" }),
      stdio: ["pipe", "pipe", "pipe"],
    }),
  );
  try {
    tracked.child.stdin.write('{"not":"a json-rpc message"}\n');
    await tracked.waitForStderr(
      (stderr) => stderr.includes("Transport error:"),
      4000,
      "Timed out waiting for stdio transport error",
    );
    assert.match(tracked.stderr, /\[poros-mcp\] Transport error:/);
  } finally {
    await stopChild(tracked);
  }
});
