import assert from "node:assert/strict";
import test from "node:test";
import { createLogger } from "../dist/index.js";
import {
  TEST_FIELD_KEYS,
  baseBindings,
  collectSink,
} from "./logger-test-helpers.mjs";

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

test("selects the matching console method for each severity", () => {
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
      bindings: baseBindings("req_console_severity"),
      allowedFieldKeys: TEST_FIELD_KEYS,
    });
    logger.debug("search.provider.completed", { provider: "mock" });
    logger.warn("search.completed", { searchStatus: "partial" });
    logger.error("search.failed", { errorCode: "EXECUTION_FAILED" });
    logger.info("gateway.execute", { status: 200 });
    assert.equal(seen[0][0], "debug");
    assert.equal(seen[1][0], "warn");
    assert.equal(seen[2][0], "error");
    assert.equal(seen[3][0], "info");
  } finally {
    console.debug = originals.debug;
    console.info = originals.info;
    console.warn = originals.warn;
    console.error = originals.error;
  }
});

test("custom sinks receive each record exactly once", () => {
  const { records, sink } = collectSink();
  const logger = createLogger({
    level: "info",
    sink,
    bindings: baseBindings("req_custom_sink"),
    allowedFieldKeys: TEST_FIELD_KEYS,
  });
  logger.info("gateway.execute", { status: 200 });
  assert.equal(records.length, 1);
  assert.equal(records[0].event, "gateway.execute");
});
