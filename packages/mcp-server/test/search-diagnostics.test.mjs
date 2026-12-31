import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeError } from "@workspace/agent-runtime";
import {
  SENTINEL_QUERY,
  callSearch,
  callTool,
  makeRuntime,
} from "./search-diagnostics-helpers.mjs";

test("emits one safe completion event for a successful explicit-provider search", async () => {
  const events = [];
  const result = await callSearch(
    makeRuntime(),
    { query: SENTINEL_QUERY, providers: ["mock"] },
    (event) => events.push(event),
  );
  assert.notEqual(result.isError, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "completed");
  assert.equal(events[0].searchStatus, "complete");
  assert.equal(events[0].selectionMode, "explicit");
  assert.equal(events[0].profile, undefined);
  assert.equal(events[0].returned, 1);
  assert.equal(
    events[0].completedProviders +
      events[0].partialProviders +
      events[0].failedProviders +
      events[0].skippedProviders,
    events[0].providerCount,
  );
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes(SENTINEL_QUERY), false);
  assert.equal(serialized.includes("Frontend Engineer"), false);
});

test("zero-result complete searches still emit search completion data", async () => {
  const events = [];
  const result = await callSearch(
    makeRuntime({ empty: true }),
    { query: "no-matches", providers: ["mock"] },
    (event) => events.push(event),
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.opportunities.length, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].searchStatus, "complete");
  assert.equal(events[0].returned, 0);
});

test("structured execution failures emit one failed diagnostic with result statistics", async () => {
  const events = [];
  const result = await callSearch(
    makeRuntime({ fail: true }),
    { query: SENTINEL_QUERY, providers: ["mock"] },
    (event) => events.push(event),
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.metadata.status, "failed");
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "failed");
  assert.equal(events[0].searchStatus, "failed");
  assert.equal(typeof events[0].executionId, "string");
  assert.equal(typeof events[0].providerCount, "number");
  assert.equal(typeof events[0].upstreamRequests, "number");
  assert.equal(JSON.stringify(events).includes("SENTINEL_ERROR_TEXT"), false);
});

test("runtime exceptions emit one failed diagnostic and keep the original error mapping", async () => {
  const events = [];
  const runtime = makeRuntime();
  runtime.search = async () => {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "SENTINEL_RUNTIME_ERROR",
      details: { query: SENTINEL_QUERY },
    });
  };
  const result = await callSearch(
    runtime,
    { query: SENTINEL_QUERY, providers: ["mock"] },
    (event) => events.push(event),
  );
  assert.equal(result.isError, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "failed");
  assert.equal(events[0].errorCode, "INVALID_INPUT");
  assert.equal(events[0].executionId, undefined);
  assert.equal(events[0].returned, undefined);
  assert.equal(JSON.stringify(result).includes("INVALID_INPUT"), true);
  assert.equal(
    JSON.stringify(events).includes("SENTINEL_RUNTIME_ERROR"),
    false,
  );
  assert.equal(JSON.stringify(events).includes(SENTINEL_QUERY), false);
});

test("a rejecting observer does not replace the original runtime error", async () => {
  const runtime = makeRuntime();
  runtime.search = async () => {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "SENTINEL_RUNTIME_ERROR",
    });
  };
  const result = await callSearch(
    runtime,
    { query: "Frontend", providers: ["mock"] },
    async () => {
      throw new Error("observer rejected SENTINEL_OBSERVER");
    },
  );
  assert.equal(result.isError, true);
  assert.equal(JSON.stringify(result).includes("INVALID_INPUT"), true);
  assert.equal(JSON.stringify(result).includes("SENTINEL_OBSERVER"), false);
});

test("rejecting observers do not produce unhandled rejections", async () => {
  const seen = [];
  const onUnhandled = (reason) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const result = await callSearch(
      makeRuntime(),
      { query: "Frontend", providers: ["mock"] },
      async () => {
        throw new Error("observer rejected SENTINEL_OBSERVER");
      },
    );
    assert.notEqual(result.isError, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(seen.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("observer failures do not change a successful tool result", async () => {
  const result = await callSearch(
    makeRuntime(),
    { query: "Frontend", providers: ["mock"] },
    () => {
      throw new Error("observer failed SENTINEL_OBSERVER");
    },
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.opportunities.length, 1);
});

test("local servers without a callback stay silent", async () => {
  const result = await callSearch(
    makeRuntime(),
    { query: "Frontend", providers: ["mock"] },
    undefined,
  );
  assert.notEqual(result.isError, true);
});

test("non-search tools do not emit search completion events", async () => {
  const events = [];
  const listed = await callTool(
    makeRuntime(),
    "poros_list_providers",
    {},
    (event) => events.push(event),
  );
  assert.notEqual(listed.isError, true);
  assert.equal(events.length, 0);
});
