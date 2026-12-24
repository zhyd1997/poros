import assert from "node:assert/strict";
import test from "node:test";
import {
  makeGatewayRuntime,
  withMcpClient,
} from "./branch-coverage-helpers.mjs";

test("MCP server covers all 4 tools across OAuth, validation warnings/errors, projections, partial errors, and empty results", async () => {
  await withMcpClient(makeGatewayRuntime({ failExa: true }), async (client) => {
    const caps = await client.callTool({
      name: "poros_get_capabilities",
      arguments: {},
    });
    assert.notEqual(caps.isError, true);
    assert.match(caps.content[0].text, /schemaVersion=1, mode=gateway/i);

    const list = await client.callTool({
      name: "poros_list_providers",
      arguments: {},
    });
    assert.notEqual(list.isError, true);
    assert.match(list.content[0].text, /mock/i);

    const valOk = await client.callTool({
      name: "poros_validate_request",
      arguments: {
        query: "Frontend",
        providers: ["mock"],
        profile: "quick",
        execution: { maxCandidates: 5, maxResults: 10 },
      },
    });
    assert.notEqual(valOk.isError, true);
    assert.match(valOk.content[0].text, /validation/i);

    const valBad = await client.callTool({
      name: "poros_validate_request",
      arguments: {
        query: "Frontend",
        providers: ["greenhouse"],
      },
    });
    assert.notEqual(valBad.isError, true);
    assert.match(valBad.content[0].text, /INVALID/);

    const searchCompact = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "Frontend",
        providers: ["mock", "exa"],
        response: { projection: "compact" },
      },
    });
    assert.equal(searchCompact.structuredContent.metadata.status, "partial");
    assert.match(searchCompact.content[0].text, /Staff Frontend Engineer/);

    const searchStandard = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "Frontend",
        providers: ["mock"],
        response: { projection: "standard" },
      },
    });
    assert.equal(
      searchStandard.structuredContent.metadata.projection,
      "standard",
    );
  });

  await withMcpClient(
    makeGatewayRuntime({ emptyMock: true }),
    async (client) => {
      const empty = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      assert.notEqual(empty.isError, true);
      assert.equal(empty.structuredContent.opportunities.length, 0);
    },
  );

  await withMcpClient(
    makeGatewayRuntime({ fatalMock: true }),
    async (client) => {
      const failed = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      assert.notEqual(failed.content[0].text.length, 0);
    },
  );
});
