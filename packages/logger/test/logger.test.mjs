import assert from "node:assert/strict";
import test from "node:test";
import {
  copySafeFields,
  createLogger,
  defaultLogLevelForEnvironment,
  isLogSeverity,
  resolveLogLevel,
  resolveWorkerLogLevel,
  sanitizeEventName,
  sanitizeService,
  toDurationMs,
} from "../dist/index.js";

function collectSink() {
  const records = [];
  return {
    records,
    sink(record) {
      records.push(record);
    },
  };
}

function baseBindings(requestId = "req_logger_test_01") {
  return {
    service: "poros-logger-test",
    version: "0.5.6",
    environment: "local",
    requestId,
  };
}

const TEST_FIELD_KEYS = [
  "durationMs",
  "status",
  "provider",
  "searchStatus",
  "errorCode",
];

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

test("business fields cannot override reserved keys", () => {
  const { records, sink } = collectSink();
  const logger = createLogger({
    level: "info",
    sink,
    bindings: {
      ...baseBindings("req_reserved_0001"),
      correlationId: "corr_reserved_0001",
      executionId: "exec_reserved_0001",
    },
    allowedFieldKeys: TEST_FIELD_KEYS,
  });
  logger.info("gateway.execute", {
    level: "error",
    event: "forged.event",
    service: "attacker",
    requestId: "forged-request",
    correlationId: "forged-correlation",
    executionId: "forged-execution",
    status: 200,
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].level, "info");
  assert.equal(records[0].event, "gateway.execute");
  assert.equal(records[0].service, "poros-logger-test");
  assert.equal(records[0].requestId, "req_reserved_0001");
  assert.equal(records[0].correlationId, "corr_reserved_0001");
  assert.equal(records[0].executionId, "exec_reserved_0001");
  assert.equal(records[0].status, 200);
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

test("sink and field thunk failures do not throw", () => {
  const logger = createLogger({
    level: "debug",
    sink() {
      throw new Error("sink failed SENTINEL_SINK_FAILURE");
    },
    bindings: baseBindings(),
  });
  assert.doesNotThrow(() => {
    logger.info("search.completed", { searchStatus: "complete" });
  });
  assert.doesNotThrow(() => {
    logger.debug("search.provider.completed", () => {
      throw new Error("thunk failed SENTINEL_THUNK_FAILURE");
    });
  });
});

test("duration values are finite non-negative integers", () => {
  assert.equal(toDurationMs(12.6), 13);
  assert.equal(toDurationMs(-4), 0);
  assert.equal(toDurationMs(Number.NaN), undefined);
  assert.equal(toDurationMs(Number.POSITIVE_INFINITY), undefined);
  const { records, sink } = collectSink();
  const logger = createLogger({
    level: "info",
    sink,
    bindings: baseBindings(),
    allowedFieldKeys: TEST_FIELD_KEYS,
  });
  logger.info("gateway.execute", { durationMs: 9.2, status: 200 });
  logger.info("gateway.execute", { durationMs: Number.NaN, status: 200 });
  assert.equal(records[0].durationMs, 9);
  assert.equal("durationMs" in records[1], false);
});

test("nested objects and unknown keys are dropped", () => {
  const { records, sink } = collectSink();
  const logger = createLogger({
    level: "info",
    sink,
    bindings: baseBindings(),
    allowedFieldKeys: TEST_FIELD_KEYS,
  });
  logger.info("search.completed", {
    searchStatus: "complete",
    query: "SENTINEL_QUERY_TEXT",
    extra: { nested: "SENTINEL_NESTED" },
    metadata: "SENTINEL_METADATA",
  });
  const serialized = JSON.stringify(records);
  assert.equal(serialized.includes("SENTINEL_QUERY_TEXT"), false);
  assert.equal(serialized.includes("SENTINEL_NESTED"), false);
  assert.equal(serialized.includes("SENTINEL_METADATA"), false);
  assert.equal(records[0].searchStatus, "complete");
});

test("covers remaining sanitizers, severities, and console methods", () => {
  assert.equal(isLogSeverity("warn"), true);
  assert.equal(isLogSeverity("trace"), false);
  assert.equal(defaultLogLevelForEnvironment("local"), "debug");
  assert.equal(defaultLogLevelForEnvironment("production"), "info");
  assert.equal(resolveLogLevel(12, "debug"), "debug");
  assert.equal(
    resolveWorkerLogLevel({ configured: "warn", environment: "local" }),
    "warn",
  );
  assert.equal(sanitizeEventName(12), "log.invalid_event");
  assert.equal(sanitizeEventName("Bad Event"), "log.invalid_event");
  assert.equal(sanitizeService("bad service", "fallback"), "fallback");
  assert.deepEqual(copySafeFields(undefined, new Set(["status"])), {});
  assert.deepEqual(
    copySafeFields(
      { status: 200, level: "error" },
      new Set(["status", "level"]),
    ),
    { status: 200 },
  );

  const seen = [];
  const originals = {
    debug: console.debug,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  console.debug = (...args) => seen.push(["debug", args[0]]);
  console.info = (...args) => seen.push(["info", args[0]]);
  console.warn = (...args) => seen.push(["warn", args[0]]);
  console.error = (...args) => seen.push(["error", args[0]]);
  try {
    const logger = createLogger({
      level: "debug",
      bindings: {
        service: "bad service",
        version: "",
        environment: "??",
        requestId: "short",
        correlationId: "bad id",
      },
      allowedFieldKeys: TEST_FIELD_KEYS,
    });
    logger.debug("search.provider.completed", { provider: "mock" });
    logger.warn("search.completed", { searchStatus: "partial" });
    logger.error("search.failed", { errorCode: "EXECUTION_FAILED" });
    const child = logger.child({
      requestId: "req_child_console",
      gatewayRequestId: "gw_child_console",
      executionId: "exec_child_console",
    });
    child.info("!!!", { durationMs: 3 });
    assert.equal(seen[0][0], "debug");
    assert.equal(seen[1][0], "warn");
    assert.equal(seen[2][0], "error");
    assert.equal(seen[3][1].event, "log.invalid_event");
    assert.equal(seen[3][1].service, "unknown-service");
    assert.equal(seen[3][1].requestId, "req_child_console");
    assert.equal(seen[3][1].gatewayRequestId, "gw_child_console");
  } finally {
    console.debug = originals.debug;
    console.info = originals.info;
    console.warn = originals.warn;
    console.error = originals.error;
  }
});

test("rejecting async sinks do not produce unhandled rejections", async () => {
  const seen = [];
  const onUnhandled = (reason) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const logger = createLogger({
      level: "info",
      sink: async () => {
        throw new Error("async sink failed SENTINEL_ASYNC_SINK");
      },
      bindings: baseBindings(),
    });
    logger.info("gateway.execute", { status: 200 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(seen.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("invalid correlation values are omitted from child bindings", () => {
  const { records, sink } = collectSink();
  const logger = createLogger({
    level: "info",
    sink,
    bindings: baseBindings("req_corr_parent"),
    allowedFieldKeys: TEST_FIELD_KEYS,
  }).child({
    correlationId: "bad id",
    gatewayRequestId: "gw_valid_0001",
  });
  logger.info("gateway.execute", { status: 200 });
  assert.equal(records[0].correlationId, undefined);
  assert.equal(records[0].gatewayRequestId, "gw_valid_0001");
});

test("default console sink writes one object per record", () => {
  const seen = [];
  const original = console.info;
  console.info = (...args) => {
    seen.push(args);
  };
  try {
    const logger = createLogger({
      level: "info",
      bindings: baseBindings("req_console_0001"),
      allowedFieldKeys: TEST_FIELD_KEYS,
    });
    logger.info("gateway.execute", { status: 200, durationMs: 4 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].length, 1);
    assert.equal(typeof seen[0][0], "object");
    assert.equal(seen[0][0].event, "gateway.execute");
    assert.equal(seen[0][0].requestId, "req_console_0001");
  } finally {
    console.info = original;
  }
});
