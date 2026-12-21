import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const mcpBin = fileURLToPath(new URL("../bin/poros-mcp", import.meta.url));
const cliBin = fileURLToPath(new URL("../../cli/bin/poros", import.meta.url));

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

function isChildClosed(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function trackChild(child) {
  let stderr = "";
  let spawnError = null;
  let closedResult = null;
  const stderrWaiters = new Set();
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const notify = () => {
    for (const waiter of stderrWaiters) waiter();
  };

  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      notify();
    });
  }

  child.once("error", (error) => {
    spawnError = error;
    notify();
  });
  child.once("close", (code, signal) => {
    closedResult = { code, signal, error: spawnError };
    resolveClosed(closedResult);
    notify();
  });

  function withTimeout(promise, timeoutMs, message) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  return {
    child,
    closed,
    get stderr() {
      return stderr;
    },
    get spawnError() {
      return spawnError;
    },
    async waitUntilClosed(timeoutMs, message) {
      return closedResult ?? (await withTimeout(closed, timeoutMs, message));
    },
    async waitForClose(timeoutMs, message) {
      if (spawnError) throw spawnError;
      const result = await this.waitUntilClosed(timeoutMs, message);
      if (result.error) throw result.error;
      return result;
    },
    waitForStderr(predicate, timeoutMs, message) {
      if (predicate(stderr)) return Promise.resolve(stderr);
      if (spawnError) return Promise.reject(spawnError);
      if (closedResult) {
        return Promise.reject(
          closedResult.error ??
            new Error(
              `${message}: process closed before expected stderr (code=${closedResult.code}, signal=${closedResult.signal})`,
            ),
        );
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(message));
        }, timeoutMs);
        const check = () => {
          if (predicate(stderr)) {
            cleanup();
            resolve(stderr);
            return;
          }
          if (spawnError) {
            cleanup();
            reject(spawnError);
            return;
          }
          if (closedResult) {
            cleanup();
            reject(
              closedResult.error ??
                new Error(
                  `${message}: process closed before expected stderr (code=${closedResult.code}, signal=${closedResult.signal})`,
                ),
            );
          }
        };
        const cleanup = () => {
          clearTimeout(timer);
          stderrWaiters.delete(check);
        };
        stderrWaiters.add(check);
      });
    },
  };
}

async function stopChild(tracked, { termMs = 2000, killMs = 2000 } = {}) {
  const { child } = tracked;
  if (!tracked.spawnError && !isChildClosed(child) && child.pid) {
    child.kill("SIGTERM");
    try {
      await tracked.waitUntilClosed(termMs, "SIGTERM shutdown timed out");
    } catch (error) {
      if (!isChildClosed(child) && child.pid) child.kill("SIGKILL");
      await tracked.waitUntilClosed(killMs, "SIGKILL shutdown timed out");
      if (!isChildClosed(child)) throw error;
    }
  }
  await tracked.waitUntilClosed(killMs, "Child close wait timed out");
}

test("trackChild propagates spawn ENOENT without a stderr timeout", async () => {
  const tracked = trackChild(
    spawn("/definitely/missing-poros-mcp-bin", [], {
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  const started = Date.now();
  try {
    await assert.rejects(
      () =>
        tracked.waitForStderr(
          () => false,
          2000,
          "Timed out waiting for stdio transport error",
        ),
      (error) => error.code === "ENOENT",
    );
    assert.ok(Date.now() - started < 1000);
  } finally {
    await stopChild(tracked);
  }
});

test("waitForStderr fails immediately when the child closes first", async () => {
  const tracked = trackChild(
    spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  const started = Date.now();
  try {
    await assert.rejects(
      () =>
        tracked.waitForStderr(
          (stderr) => stderr.includes("never-emitted"),
          2000,
          "Timed out waiting for stderr",
        ),
      /process closed before expected stderr/,
    );
    assert.ok(Date.now() - started < 1000);
  } finally {
    await stopChild(tracked);
  }
});

test("waitForStderr resolves when the expected output arrives", async () => {
  const tracked = trackChild(
    spawn(process.execPath, ["-e", "process.stderr.write('ready\\n')"], {
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  try {
    const stderr = await tracked.waitForStderr(
      (output) => output.includes("ready"),
      2000,
      "Timed out waiting for ready",
    );
    assert.match(stderr, /ready/);
  } finally {
    await stopChild(tracked);
  }
});

test("stopChild terminates a running process with SIGTERM", async () => {
  const tracked = trackChild(
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  try {
    await stopChild(tracked, { termMs: 1000, killMs: 1000 });
    assert.equal(tracked.child.signalCode, "SIGTERM");
    assert.equal(isChildClosed(tracked.child), true);
  } finally {
    await stopChild(tracked);
  }
});

test("stopChild falls back to SIGKILL when SIGTERM is ignored", async () => {
  const tracked = trackChild(
    spawn(
      process.execPath,
      [
        "-e",
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.stderr.write('ready\\n');",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
  try {
    await tracked.waitForStderr(
      (stderr) => stderr.includes("ready"),
      2000,
      "Timed out waiting for ready",
    );
    await stopChild(tracked, { termMs: 150, killMs: 1000 });
    assert.equal(tracked.child.signalCode, "SIGKILL");
  } finally {
    await stopChild(tracked);
  }
});

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.POROS_EXECUTION_MODE;
  delete env.POROS_GATEWAY_URL;
  delete env.POROS_GATEWAY_TOKEN;
  delete env.POROS_GATEWAY_ALLOW_INSECURE_LOCAL;
  delete env.EXA_API_KEY;
  delete env.FIRECRAWL_API_KEY;
  return { ...env, ...overrides };
}

function assertLocalAuth(result, scheme) {
  const auth = result.structuredContent.authentication;
  assert.equal(auth.scheme, scheme);
  assert.equal(auth.oauthSupported, false);
  assert.match(auth.oauthExtensionBoundary, /Gateway|direct|fixture/);
  assert.ok(result.content[0].text.includes(`scheme=${scheme}`));
  assert.ok(result.content[0].text.includes("oauthSupported=false"));
  assert.ok(result.content[0].text.includes(auth.oauthExtensionBoundary));
  assert.doesNotMatch(JSON.stringify(result), /v0\.3|OIDC|planned behind/);
}

test("stdio Direct reports no MCP authentication", async () => {
  const client = new Client({ name: "direct", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [mcpBin],
        env: cleanEnv({ POROS_EXECUTION_MODE: "direct" }),
        stderr: "pipe",
      }),
    );
    assertLocalAuth(
      await client.callTool({ name: "poros_get_capabilities", arguments: {} }),
      "none",
    );
  } finally {
    await client.close();
  }
});

test("stdio MCP negotiates protocol (2025 & 2026), discovers all 4 tools, runs fixture search with CLI parity, and keeps stdout protocol-pure", async () => {
  for (const negotiationMode of ["legacy", "auto"]) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpBin],
      env: cleanEnv({ POROS_EXECUTION_MODE: "fixture" }),
      stderr: "pipe",
    });

    let stderrOutput = "";
    transport.stderr?.on("data", (chunk) => {
      stderrOutput += String(chunk);
    });

    const client = new Client(
      { name: "poros-test-client", version: "0.3.0" },
      negotiationMode === "auto"
        ? { versionNegotiation: { mode: "auto" } }
        : undefined,
    );

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "poros_get_capabilities",
        "poros_list_providers",
        "poros_search",
        "poros_validate_request",
      ]);
      for (const tool of tools) {
        assert.ok(tool.inputSchema, `${tool.name} has inputSchema`);
        assert.ok(tool.outputSchema, `${tool.name} has outputSchema`);
      }

      // poros_get_capabilities
      const capsRes = await client.callTool({
        name: "poros_get_capabilities",
        arguments: {},
      });
      assert.notEqual(capsRes.isError, true);
      assertLocalAuth(capsRes, "none");
      const caps = capsRes.structuredContent;
      assert.equal(caps.schemaVersion, 1);
      assert.equal(caps.porosVersion, "0.5.4");
      assert.equal(caps.executionMode, "fixture");

      // poros_list_providers
      const listRes = await client.callTool({
        name: "poros_list_providers",
        arguments: {},
      });
      assert.notEqual(listRes.isError, true);
      const listed = listRes.structuredContent;
      assert.equal(
        listed.providers.find((p) => p.id === "mock")?.status,
        "available",
      );
      assert.equal(
        listed.providers.find((p) => p.id === "hiringcafe")?.status,
        "blocked",
      );

      // poros_validate_request
      const validRes = await client.callTool({
        name: "poros_validate_request",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          execution: { maxResults: 10 },
        },
      });
      assert.notEqual(validRes.isError, true);
      assert.equal(validRes.structuredContent.valid, true);

      const invalidRes = await client.callTool({
        name: "poros_validate_request",
        arguments: {
          query: "Frontend",
          providers: ["hiringcafe"],
          token: "should-be-rejected",
          execution: { requestBudget: 99 },
        },
      });
      assert.notEqual(invalidRes.isError, true);
      assert.equal(invalidRes.structuredContent.valid, false);
      assert.ok(
        invalidRes.structuredContent.issues.some(
          (i) => i.code === "forbidden-input-field",
        ),
      );

      // poros_search & CLI parity
      const searchRes = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
        },
      });
      assert.notEqual(searchRes.isError, true);
      const mcpSearch = searchRes.structuredContent;
      assert.equal(mcpSearch.schemaVersion, 1);
      assert.equal(mcpSearch.metadata.status, "complete");
      assert.equal(mcpSearch.opportunities.length, 2);

      if (negotiationMode === "legacy") {
        const cli = await runCliJson(
          ["search", "Frontend", "--providers", "mock", "--format=json"],
          cleanEnv(),
        );
        assert.equal(cli.code, 0, cli.stderr);
        const cliSearch = JSON.parse(cli.stdout);
        assert.deepEqual(mcpSearch.opportunities, cliSearch.opportunities);
        assert.deepEqual(mcpSearch.metadata.counts, cliSearch.metadata.counts);
      }

      assert.ok(stderrOutput.includes("[poros-mcp]"));
    } finally {
      await client.close().catch(() => {});
    }
  }
});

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
