import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { loadGatewayRuntimeConfig } from "../src/config.js";
import { mapPrimaryProviderError } from "../src/execute/error-mapping.js";

describe("Gateway config and execution error-mapping branch coverage", () => {
  it("parses valid overrides and rejects invalid JSON/schema/numeric env vars", () => {
    const base = {
      GATEWAY_ENV: "test",
      GATEWAY_ENABLE_MOCK_PROVIDER: "true",
      GATEWAY_MAX_TIMEOUT_MS: "8000",
      GATEWAY_PROVIDER_TIMEOUTS_JSON: '{"serpapi":15000}',
      GATEWAY_DEFAULT_PROVIDER_DAILY_QUOTA: "2500",
      GATEWAY_PROVIDER_DAILY_QUOTAS_JSON: '{"mock":100}',
      GATEWAY_OPERATION_QUOTA_UNITS_JSON: '{"search":1,"expand":2}',
      GATEWAY_LLM_POLICY_JSON: JSON.stringify({
        enabled: true,
        baseUrl: "https://llm.example.test/v1",
        allowedModels: ["gpt-test"],
      }),
    } as unknown as CloudflareBindings;

    const cfg = loadGatewayRuntimeConfig(base);
    expect(cfg.enableMockProvider).toBe(true);
    expect(cfg.maxTimeoutMs).toBe(8000);
    expect(cfg.llmPolicy?.enabled).toBe(true);

    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        GATEWAY_PROVIDER_DAILY_QUOTAS_JSON: "{bad",
      }),
    ).toThrow(/JSON/i);
    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        GATEWAY_PROVIDER_DAILY_QUOTAS_JSON: '{"mock":-5}',
      }),
    ).toThrow(/schema/i);
    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        GATEWAY_LLM_POLICY_JSON: JSON.stringify({
          enabled: true,
          baseUrl: "http://insecure.example.test/v1",
          allowedModels: ["gpt-test"],
        }),
      }),
    ).toThrow(/schema/i);
    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        GATEWAY_MAX_TIMEOUT_MS: "not-a-number",
      }),
    ).toThrow();
  });

  it("maps primary provider error kinds consistently", () => {
    expect(
      mapPrimaryProviderError({
        code: "timeout",
        retryable: true,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: true,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("PROVIDER_TIMEOUT");
    expect(
      mapPrimaryProviderError({
        code: "rate-limited",
        retryable: true,
        retryAfterMs: 4000,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: false,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("UPSTREAM_RATE_LIMITED");
    expect(
      mapPrimaryProviderError({
        code: "rate-limited",
        retryable: false,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: false,
        clientAborted: false,
      }).gatewayCode,
    ).toBe("UPSTREAM_CREDIT_EXHAUSTED");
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
        code: "cancelled",
        retryable: false,
        upstreamRequests: 1,
        retries: 0,
        serverTimedOut: false,
        clientAborted: true,
      }).gatewayCode,
    ).toBe("REQUEST_CANCELLED");
  });

  it("handles QuotaCoordinator invalid-parameters, mismatch conflict, and pruning", async () => {
    const id = env.QUOTA_COORDINATOR.idFromName("branch-coverage-quota");
    const stub = env.QUOTA_COORDINATOR.get(id);
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);

    const invalid = await stub.reserveQuota({
      reservationId: "",
      principalId: "p1",
      providerId: "mock",
      operation: "search",
      units: 0,
      principalDailyLimit: 5,
      providerDailyLimit: 5,
      nowMs,
    });
    expect(invalid.allowed).toBe(false);
    if (!invalid.allowed && invalid.conflict) {
      expect(invalid.reason).toBe("invalid-parameters");
    }

    const first = await stub.reserveQuota({
      reservationId: "res-dup-1",
      principalId: "p1",
      providerId: "mock",
      operation: "search",
      units: 1,
      principalDailyLimit: 5,
      providerDailyLimit: 5,
      nowMs,
    });
    expect(first.allowed).toBe(true);

    const same = await stub.reserveQuota({
      reservationId: "res-dup-1",
      principalId: "p1",
      providerId: "mock",
      operation: "search",
      units: 1,
      principalDailyLimit: 5,
      providerDailyLimit: 5,
      nowMs,
    });
    expect(same.allowed && same.alreadyReserved).toBe(true);

    const mismatch = await stub.reserveQuota({
      reservationId: "res-dup-1",
      principalId: "p1",
      providerId: "mock",
      operation: "search",
      units: 2,
      principalDailyLimit: 5,
      providerDailyLimit: 5,
      nowMs,
    });
    expect(mismatch.allowed).toBe(false);
    if (!mismatch.allowed && mismatch.conflict) {
      expect(mismatch.reason).toBe("reservation-parameter-mismatch");
    }

    const pruned = await stub.pruneExpiredRecords(
      nowMs + 10 * 24 * 60 * 60 * 1000,
      7,
    );
    expect(pruned.deletedReservations).toBeGreaterThanOrEqual(1);
  });
});
