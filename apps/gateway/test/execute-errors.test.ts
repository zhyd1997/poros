import { describe, expect, it } from "vitest";
import { LlmUpstreamError } from "@workspace/llm";
import { mapLlmError, mapPrimaryProviderError } from "../src/execute/errors.js";

describe("Gateway execute error mapping", () => {
  it("maps provider cancellation, timeout, quota, and invalid-request branches", () => {
    expect(
      mapPrimaryProviderError({
        code: "cancelled",
        retryable: false,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: true,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("PROVIDER_TIMEOUT");
    expect(
      mapPrimaryProviderError({
        code: "cancelled",
        retryable: false,
        upstreamRequests: 0,
        retries: 0,
        serverTimedOut: false,
        clientAborted: true,
      }).gatewayCode,
    ).toBe("REQUEST_CANCELLED");
    expect(
      mapPrimaryProviderError({
        code: "unauthorized",
        retryable: false,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: false,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("PROVIDER_AUTH_FAILED");
    expect(
      mapPrimaryProviderError({
        code: "timeout",
        retryable: true,
        retryAfterMs: 250,
        upstreamRequests: 1,
        retries: 1,
        serverTimedOut: false,
        clientAborted: false,
      }),
    ).toMatchObject({ gatewayCode: "PROVIDER_TIMEOUT", retryAfterMs: 250 });
    expect(
      mapPrimaryProviderError({
        code: "rate-limited",
        retryable: false,
        retryAfterMs: 500,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: false,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("UPSTREAM_CREDIT_EXHAUSTED");
    expect(
      mapPrimaryProviderError({
        code: "rate-limited",
        retryable: true,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: false,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("UPSTREAM_RATE_LIMITED");
    expect(
      mapPrimaryProviderError({
        code: "invalid-request",
        retryable: false,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: false,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("UPSTREAM_INVALID_REQUEST");
    expect(
      mapPrimaryProviderError({
        code: "invalid-request",
        retryable: false,
        upstreamRequests: 0,
        retries: 0,
        serverTimedOut: false,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("INVALID_REQUEST");
    expect(
      mapPrimaryProviderError({
        code: "unavailable",
        retryable: true,
        retryAfterMs: 100,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: false,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("UPSTREAM_UNAVAILABLE");
    expect(
      mapPrimaryProviderError({
        code: "invalid-response",
        retryable: false,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: false,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("UPSTREAM_INVALID_RESPONSE");
  });

  it("maps LLM cancellation, timeout, and upstream error kinds", () => {
    expect(mapLlmError(new Error("boom"), false, true).gatewayCode).toBe(
      "REQUEST_CANCELLED",
    );
    expect(mapLlmError(new Error("boom"), true, false).gatewayCode).toBe(
      "PROVIDER_TIMEOUT",
    );
    const kinds = [
      ["unauthorized", "PROVIDER_AUTH_FAILED"],
      ["credit-exhausted", "UPSTREAM_CREDIT_EXHAUSTED"],
      ["rate-limited", "UPSTREAM_RATE_LIMITED"],
      ["timeout", "PROVIDER_TIMEOUT"],
      ["invalid-request", "UPSTREAM_INVALID_REQUEST"],
      ["invalid-response", "UPSTREAM_INVALID_RESPONSE"],
      ["unavailable", "UPSTREAM_UNAVAILABLE"],
    ] as const;
    for (const [kind, code] of kinds) {
      expect(
        mapLlmError(
          new LlmUpstreamError({
            kind,
            message: kind,
            retryable: kind === "unavailable",
            retryAfterMs: 50,
            upstreamDispatched: true,
          }),
          false,
          false,
        ).gatewayCode,
      ).toBe(code);
    }
    expect(mapLlmError("nope", false, false).gatewayCode).toBe(
      "UPSTREAM_FAILURE",
    );
  });
});
