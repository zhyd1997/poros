import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex } from "../src/auth/principals.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";
import { QuotaUnavailableError } from "../src/quota/service.js";

describe("QuotaCoordinator SQLite Durable Object", () => {
  it("atomically enforces per-principal and per-provider daily quotas under concurrent bursts", async () => {
    const stub = env.QUOTA_COORDINATOR.getByName("burst-test");
    const fixedNow = Date.parse("2026-12-06T12:00:00Z");

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        stub.reserveQuota({
          reservationId: `burst-req-${idx}`,
          principalId: "agent-a",
          providerId: "exa",
          operation: "search",
          units: 1,
          principalDailyLimit: 5,
          providerDailyLimit: 100,
          nowMs: fixedNow,
        }),
      ),
    );

    const allowed = results.filter((r) => r.allowed);
    const denied = results.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(5);
    expect(denied).toHaveLength(7);
    for (const d of denied) {
      expect(d.allowed).toBe(false);
      if (!d.allowed) {
        expect(d.exceededScope).toBe("principal");
        expect(d.retryAfterSeconds).toBe(12 * 3600);
        expect(d.resetAt).toBe("2026-12-07T00:00:00.000Z");
      }
    }

    // Shared provider daily limit across multiple principals
    const p2Results = await Promise.all(
      Array.from({ length: 4 }, (_, idx) =>
        stub.reserveQuota({
          reservationId: `shared-provider-${idx}`,
          principalId: "agent-b",
          providerId: "exa",
          operation: "search",
          units: 2,
          principalDailyLimit: 100,
          providerDailyLimit: 8,
          nowMs: fixedNow,
        }),
      ),
    );
    // Already 5 used on exa by agent-a -> only one 2-unit call fits (5+2=7 <= 8), next (7+2=9 > 8) denied
    expect(p2Results.filter((r) => r.allowed)).toHaveLength(1);
    const providerDenied = p2Results.filter((r) => !r.allowed);
    expect(providerDenied).toHaveLength(3);
    expect(
      providerDenied.every((r) => !r.allowed && r.exceededScope === "provider"),
    ).toBe(true);
  });

  it("handles idempotent reservation IDs, UTC day rollover, eviction recovery, and retention pruning", async () => {
    const stub = env.QUOTA_COORDINATOR.getByName("lifecycle-test");
    const day1 = Date.parse("2026-12-06T23:59:50Z");
    const day2 = Date.parse("2026-12-07T00:00:05Z");

    const first = await stub.reserveQuota({
      reservationId: "idem-req-1",
      principalId: "agent-c",
      providerId: "jobspipe",
      operation: "search",
      units: 2,
      principalDailyLimit: 2,
      providerDailyLimit: 10,
      nowMs: day1,
    });
    expect(first.allowed).toBe(true);

    // Repeating the same reservationId is idempotent and does not double-charge.
    const dup = await stub.reserveQuota({
      reservationId: "idem-req-1",
      principalId: "agent-c",
      providerId: "jobspipe",
      operation: "search",
      units: 2,
      principalDailyLimit: 2,
      providerDailyLimit: 10,
      nowMs: day1,
    });
    expect(dup.allowed).toBe(true);
    if (dup.allowed) {
      expect(dup.alreadyReserved).toBe(true);
    }

    // Evict the DO to prove SQLite state survives restart/eviction.
    await evictDurableObject(stub);
    const afterEvict = await stub.reserveQuota({
      reservationId: "idem-req-2",
      principalId: "agent-c",
      providerId: "jobspipe",
      operation: "search",
      units: 1,
      principalDailyLimit: 2,
      providerDailyLimit: 10,
      nowMs: day1,
    });
    expect(afterEvict.allowed).toBe(false);

    // UTC midnight rollover resets daily quota cleanly.
    const afterRollover = await stub.reserveQuota({
      reservationId: "day2-req-1",
      principalId: "agent-c",
      providerId: "jobspipe",
      operation: "search",
      units: 1,
      principalDailyLimit: 2,
      providerDailyLimit: 10,
      nowMs: day2,
    });
    expect(afterRollover.allowed).toBe(true);
    if (afterRollover.allowed) {
      expect(afterRollover.bucketDate).toBe("2026-12-07");
    }

    // Retention pruning removes expired rows (older than 7 days) and alarm executes cleanly.
    const oldDay = Date.parse("2026-11-01T12:00:00Z");
    await stub.reserveQuota({
      reservationId: "ancient-req-1",
      principalId: "agent-old",
      providerId: "jobspipe",
      operation: "search",
      units: 1,
      principalDailyLimit: 10,
      providerDailyLimit: 10,
      nowMs: oldDay,
    });
    const pruned = await stub.pruneExpiredRecords(day2, 7);
    expect(pruned.deletedReservations).toBeGreaterThanOrEqual(1);
    expect(pruned.deletedCounters).toBeGreaterThanOrEqual(2);

    const alarmRan = await runDurableObjectAlarm(stub);
    expect(typeof alarmRan).toBe("boolean");
  });

  it("fails closed without dispatching upstream when QuotaService is unavailable and does not refund failed attempts", async () => {
    const token = "pgw_quota_failclosed_token_123456";
    const tokenSha256 = await sha256Hex(token);
    let upstreamCalls = 0;

    const failClosedApp = createGatewayApp({
      principalsConfig: {
        schemaVersion: 1,
        principals: [
          {
            id: "agent-fc",
            enabled: true,
            tokenSha256,
            allowedProviders: ["exa"],
            allowedOperations: ["search"],
            rateLimitTier: "standard",
            dailyQuotaUnits: 10,
          },
        ],
      },
      credentialResolver: createStaticCredentialResolver({
        exa: { kind: "api-key", values: { EXA_API_KEY: "fake-exa-key-1234" } },
      }),
      quotaService: {
        async reserve() {
          throw new QuotaUnavailableError();
        },
        async markOutcome() {},
      },
      fetch: async () => {
        upstreamCalls++;
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      },
      logSink: () => {},
    });

    const failClosedRes = await failClosedApp.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(failClosedRes.status).toBe(503);
    const body = (await failClosedRes.json()) as { error: { code: string } };
    expect(body.error.code).toBe("PROVIDER_UNAVAILABLE");
    expect(upstreamCalls).toBe(0);

    // Uncertain upstream failure (HTTP 500) still consumes quota and is NOT refunded.
    const fixedNow = () => new Date("2026-12-06T15:00:00Z");
    const noRefundApp = createGatewayApp({
      now: fixedNow,
      principalsConfig: {
        schemaVersion: 1,
        principals: [
          {
            id: "agent-norefund",
            enabled: true,
            tokenSha256,
            allowedProviders: ["exa"],
            allowedOperations: ["search"],
            rateLimitTier: "standard",
            dailyQuotaUnits: 1,
          },
        ],
      },
      credentialResolver: createStaticCredentialResolver({
        exa: { kind: "api-key", values: { EXA_API_KEY: "fake-exa-key-1234" } },
      }),
      fetch: async () => new Response("upstream crash", { status: 503 }),
      logSink: () => {},
    });

    const firstAttempt = await noRefundApp.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(firstAttempt.status).toBe(503);

    const secondAttempt = await noRefundApp.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(secondAttempt.status).toBe(429);
    const secondBody = (await secondAttempt.json()) as {
      error: { code: string };
    };
    expect(secondBody.error.code).toBe("QUOTA_EXCEEDED");
    expect(secondAttempt.headers.get("retry-after")).toBeTruthy();
  });
});
