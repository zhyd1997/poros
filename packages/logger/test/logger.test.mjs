import assert from "node:assert/strict";
import test from "node:test";
import {
  createLogger,
  defaultLogLevelForEnvironment,
  resolveLogLevel,
  resolveWorkerLogLevel,
} from "../dist/index.js";
import {
  TEST_FIELD_KEYS,
  baseBindings,
  collectSink,
} from "./logger-test-helpers.mjs";

test("filters by level before constructing expensive fields", () => {
  const { records, sink } = collectSink();
  const logger = createLogger({
    level: "info",
    sink,
    bindings: baseBindings(),
    allowedFieldKeys: TEST_FIELD_KEYS,
  });
  let constructed = 0;
  logger.debug("search.provider.completed", () => {
    constructed += 1;
    return { provider: "mock" };
  });
  logger.info("search.completed", { searchStatus: "complete" });
  assert.equal(constructed, 0);
  assert.equal(records.length, 1);
  assert.equal(records[0].event, "search.completed");
  assert.equal(records[0].level, "info");
});

test("silent suppresses every severity", () => {
  const { records, sink } = collectSink();
  const logger = createLogger({
    silent: true,
    sink,
    bindings: baseBindings(),
  });
  logger.debug("search.completed");
  logger.info("search.completed");
  logger.warn("search.completed");
  logger.error("search.failed");
  assert.equal(records.length, 0);
  assert.equal(logger.level, "silent");
});

test("unknown log level falls back to info without echoing the raw value", () => {
  assert.equal(resolveLogLevel("VERBOSE", "debug"), "info");
  assert.equal(resolveLogLevel("   ", "debug"), "debug");
  assert.equal(resolveWorkerLogLevel({ environment: "local" }), "debug");
  assert.equal(resolveWorkerLogLevel({ environment: "production" }), "info");
  assert.equal(
    resolveWorkerLogLevel({
      configured: "not-a-level",
      environment: "local",
    }),
    "info",
  );
  const { records, sink } = collectSink();
  const logger = createLogger({
    level: "trace-everything",
    sink,
    bindings: baseBindings(),
    allowedFieldKeys: TEST_FIELD_KEYS,
  });
  logger.debug("search.provider.completed", { provider: "mock" });
  logger.info("gateway.execute", { status: 200 });
  assert.equal(logger.level, "info");
  assert.equal(records.length, 1);
  assert.equal(JSON.stringify(records).includes("trace-everything"), false);
});

test("defaults local environments to debug and production to info", () => {
  assert.equal(defaultLogLevelForEnvironment("local"), "debug");
  assert.equal(defaultLogLevelForEnvironment("production"), "info");
  assert.equal(resolveLogLevel(12, "debug"), "debug");
  assert.equal(
    resolveWorkerLogLevel({ configured: "warn", environment: "local" }),
    "warn",
  );
});

test("child loggers isolate request context", () => {
  const { records, sink } = collectSink();
  const parent = createLogger({
    level: "debug",
    sink,
    bindings: baseBindings("req_parent_0001"),
    allowedFieldKeys: TEST_FIELD_KEYS,
  });
  const childA = parent.child({ requestId: "req_child_aaaa" });
  const childB = parent.child({
    requestId: "req_child_bbbb",
    correlationId: "corr_child_bbbb",
  });
  childA.info("mcp.request.completed", { status: 200 });
  childB.info("mcp.request.completed", { status: 200 });
  parent.info("mcp.request.completed", { status: 200 });
  assert.deepEqual(
    records.map((record) => record.requestId),
    ["req_child_aaaa", "req_child_bbbb", "req_parent_0001"],
  );
  assert.equal(records[1].correlationId, "corr_child_bbbb");
  assert.equal(parent.bindings.requestId, "req_parent_0001");
});

test("concurrent child loggers do not mix request ids", async () => {
  const { records, sink } = collectSink();
  const parent = createLogger({
    level: "info",
    sink,
    bindings: baseBindings("req_parent_concurrent"),
    allowedFieldKeys: TEST_FIELD_KEYS,
  });
  await Promise.all(
    Array.from({ length: 20 }, async (_, index) => {
      const requestId = `req_concurrent_${String(index).padStart(2, "0")}`;
      const child = parent.child({ requestId });
      await Promise.resolve();
      child.info("search.completed", { searchStatus: "complete" });
    }),
  );
  assert.equal(records.length, 20);
  const ids = new Set(records.map((record) => record.requestId));
  assert.equal(ids.size, 20);
  for (const record of records) {
    assert.match(record.requestId, /^req_concurrent_\d{2}$/);
  }
});
