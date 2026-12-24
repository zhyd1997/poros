import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  mcpBin,
  runCliJson,
  isChildClosed,
  trackChild,
  stopChild,
  cleanEnv,
  assertLocalAuth,
} from "./mcp-stdio-helpers.mjs";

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
