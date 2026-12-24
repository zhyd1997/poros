import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntime, utf8ByteLength } from "@workspace/agent-runtime";
import {
  connectInMemoryMcp,
  makeRichJoboRecords,
} from "./v033-cross-agent-compatibility-helpers.mjs";

test("v0.3.3 Workstream F (Scenarios 1–6): MCP discovery, projections, 8/16/32/64 KiB wire budgets, EN/ZH Unicode, valid JSON/SSE framing", async () => {
  const secretKey = "jobo_secret_never_leak_999888";
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: { JOBO_API_KEY: secretKey },
    providerDeps: {
      now: () => new Date("2026-12-07T12:00:00.000Z"),
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: makeRichJoboRecords(20),
            total: 20,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    },
  });

  const { client, close } = await connectInMemoryMcp(runtime);
  try {
    // 1. Capability discovery
    const capsRes = await client.callTool({
      name: "poros_get_capabilities",
      arguments: {},
    });
    assert.notEqual(capsRes.isError, true);
    assert.deepEqual(capsRes.structuredContent.responseProjections, [
      "compact",
      "standard",
      "full",
    ]);
    assert.deepEqual(
      capsRes.structuredContent.recommendedResponseByteBudgets,
      [8_192, 16_384, 32_768, 65_536],
    );

    // 2. Full vs standard vs compact comparison + non-duplicative compact text summary
    const fullRes = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "Engineer 工程师",
        providers: ["jobo"],
        execution: { maxResults: 15, requestBudget: 1 },
        response: { projection: "full" },
      },
    });
    assert.notEqual(fullRes.isError, true);
    assert.equal(fullRes.structuredContent.opportunities.length, 15);
    const fullWireBytes = utf8ByteLength(JSON.stringify(fullRes));

    const compactRes = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "Engineer 工程师",
        providers: ["jobo"],
        execution: { maxResults: 15, requestBudget: 1 },
        response: { projection: "compact" },
      },
    });
    assert.notEqual(compactRes.isError, true);
    assert.equal(compactRes.structuredContent.opportunities.length, 15);
    const compactWireBytes = utf8ByteLength(JSON.stringify(compactRes));
    assert.ok(
      compactWireBytes < fullWireBytes * 0.5,
      `Expected compact wire (${compactWireBytes}B) < 50% of full wire (${fullWireBytes}B)`,
    );
    // Compact text summary stays concise and never leaks secret
    const compactText = compactRes.content[0].text;
    assert.ok(utf8ByteLength(compactText) <= 1300);
    assert.equal(JSON.stringify(compactRes).includes(secretKey), false);

    // 3. Constrained budgets (8 KiB, 16 KiB, 32 KiB, 64 KiB) with mixed EN/ZH Unicode & SSE framing
    for (const budget of [8_192, 16_384, 32_768, 65_536]) {
      const res = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Engineer 工程师",
          providers: ["jobo"],
          execution: { maxResults: 20, requestBudget: 1 },
          response: { projection: "compact", maxResponseBytes: budget },
        },
      });
      assert.notEqual(res.isError, true);
      const sseWire = `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        result: res,
      })}\n\n`;
      const sseBytes = utf8ByteLength(sseWire);
      assert.ok(
        sseBytes <= budget,
        `SSE wire payload (${sseBytes}B) exceeded caller budget (${budget}B)`,
      );
      // Verify SSE data line parses cleanly as valid JSON
      const dataLine = sseWire.split("\n")[1].slice("data: ".length);
      const reparsed = JSON.parse(dataLine);
      assert.equal(reparsed.result.structuredContent.schemaVersion, 1);
      // Verify no secret leaked
      assert.equal(sseWire.includes(secretKey), false);
    }
  } finally {
    await close();
  }
});
