import assert from "node:assert/strict";
import test from "node:test";
import {
  isAbnormalProvider,
  projectSearchSuccessEvent,
} from "../dist/search-diagnostics.js";

function provider(overrides) {
  return {
    provider: "mock",
    status: "complete",
    latencyMs: 4,
    attempts: 1,
    retrieved: 1,
    valid: 1,
    stopReason: "exhausted",
    usage: {
      requests: 1,
      retries: 0,
      modelInvocations: 0,
      inputTokens: null,
      outputTokens: null,
      reportedCost: null,
      estimatedCost: null,
    },
    ...overrides,
  };
}

function result({ status, providers, errors = [] }) {
  return {
    schemaVersion: 1,
    opportunities: [],
    errors,
    metadata: {
      executionId: "exec_class_0001",
      status,
      providers,
      counts: {
        retrieved: 1,
        valid: 1,
        unique: 1,
        filteredOut: 0,
        returned: 0,
      },
      usage: {
        requests: 1,
        retries: 0,
        modelInvocations: 0,
        inputTokens: null,
        outputTokens: null,
        reportedCost: null,
        estimatedCost: null,
      },
    },
  };
}

const cases = [
  ["complete", "exhausted", [], false],
  ["partial", "budget", [], false],
  ["partial", "candidate-limit", [], false],
  ["partial", "timeout", [], true],
  ["partial", "deadline", [], true],
  [
    "partial",
    "exhausted",
    [
      {
        provider: "mock",
        code: "timeout",
        message: "SENTINEL",
        retryable: true,
      },
    ],
    true,
  ],
  [
    "partial",
    "exhausted",
    [
      {
        provider: "mock",
        code: "invalid-response",
        message: "SENTINEL",
        retryable: false,
      },
    ],
    true,
  ],
  ["partial", "repeated-cursor", [], true],
  ["partial", "unauthorized", [], true],
  ["failed", "error", [], true],
  ["skipped", "budget", [], false],
  [
    "partial",
    "exhausted",
    [
      {
        provider: "mock",
        code: "rate-limited",
        message: "SENTINEL",
        retryable: true,
      },
    ],
    true,
  ],
  [
    "partial",
    "exhausted",
    [
      {
        provider: "mock",
        code: "unavailable",
        message: "SENTINEL",
        retryable: true,
      },
    ],
    true,
  ],
];

test("classifies expected limits separately from abnormal provider outcomes", () => {
  for (const [status, stopReason, errors, abnormal] of cases) {
    const event = projectSearchSuccessEvent({
      args: { query: "SENTINEL_QUERY", providers: ["mock"] },
      result: result({
        status: status === "complete" ? "complete" : "partial",
        providers: [provider({ status, stopReason })],
        errors,
      }),
      durationMs: 5,
    });
    assert.equal(event.providers?.[0]?.provider, "mock");
    assert.equal(isAbnormalProvider(event.providers[0]), abnormal, stopReason);
    assert.equal(JSON.stringify(event).includes("SENTINEL"), false);
  }
});

test("does not attribute expansion or verification errors to providers", () => {
  const event = projectSearchSuccessEvent({
    args: { query: "Frontend", providers: ["mock"] },
    result: result({
      status: "complete",
      providers: [provider({})],
      errors: [
        {
          stage: "query-expansion",
          provider: "mock",
          code: "timeout",
          message: "SENTINEL_EXPANSION",
          retryable: true,
        },
        {
          stage: "publication-verification",
          provider: "mock",
          code: "unavailable",
          message: "SENTINEL_VERIFY",
          retryable: true,
        },
      ],
    }),
    durationMs: 3,
  });
  assert.equal(event.providers?.[0]?.errorCodes, undefined);
  assert.equal(isAbnormalProvider(event.providers[0]), false);
});
