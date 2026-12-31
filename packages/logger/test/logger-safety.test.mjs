import assert from "node:assert/strict";
import test from "node:test";
import {
  copySafeFields,
  createLogger,
  isLogSeverity,
  sanitizeEventName,
  sanitizeService,
  toDurationMs,
} from "../dist/index.js";
import {
  TEST_FIELD_KEYS,
  baseBindings,
  collectSink,
} from "./logger-test-helpers.mjs";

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

test("rejects invalid severities and sanitizes event and service names", () => {
  assert.equal(isLogSeverity("warn"), true);
  assert.equal(isLogSeverity("trace"), false);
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
});

test("sanitizes invalid logger bindings before writing records", () => {
  const { records, sink } = collectSink();
  const logger = createLogger({
    level: "debug",
    sink,
    bindings: {
      service: "bad service",
      version: "",
      environment: "??",
      requestId: "short",
      correlationId: "bad id",
    },
    allowedFieldKeys: TEST_FIELD_KEYS,
  });
  const child = logger.child({
    requestId: "req_child_console",
    gatewayRequestId: "gw_child_console",
    executionId: "exec_child_console",
  });
  child.info("!!!", { durationMs: 3 });
  assert.equal(records[0].event, "log.invalid_event");
  assert.equal(records[0].service, "unknown-service");
  assert.equal(records[0].requestId, "req_child_console");
  assert.equal(records[0].gatewayRequestId, "gw_child_console");
});
