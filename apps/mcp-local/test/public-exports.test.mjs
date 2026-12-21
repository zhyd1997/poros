import assert from "node:assert/strict";
import test from "node:test";
import { createPorosMcpServer as createFromPackage } from "poros-mcp";
import {
  createPorosMcpServer as createFromShared,
  MCP_WIRE_ENVELOPE_OVERHEAD_BYTES,
} from "@workspace/mcp-server";
import { createAgentRuntime } from "@workspace/agent-runtime";

test("poros-mcp re-exports the shared MCP server factory", () => {
  assert.equal(typeof createFromPackage, "function");
  assert.equal(createFromPackage, createFromShared);
  assert.equal(MCP_WIRE_ENVELOPE_OVERHEAD_BYTES, 1024);
});

test("poros-mcp stdio export remains available", async () => {
  const stdio = await import("poros-mcp/stdio");
  assert.equal(typeof stdio.startPorosStdioServer, "function");
  assert.equal(typeof stdio.runStdioCli, "function");
});

test("shared MCP server still constructs with a local runtime", () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "fixture" },
    availableExecutionModes: ["fixture"],
  });
  const server = createFromPackage({ runtime });
  assert.equal(typeof server.registerTool, "function");
});
