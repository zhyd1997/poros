import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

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
      if (!d.allowed && !d.conflict) {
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
      providerDenied.every(
        (r) => !r.allowed && !r.conflict && r.exceededScope === "provider",
      ),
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

    // Repeating the same reservationId with identical parameters is idempotent and does not double-charge.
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

  it("rejects duplicate reservation IDs with mismatched parameters, enforces principal-provider overrides, persists outcomes, and validates limits", async () => {
    const stub = env.QUOTA_COORDINATOR.getByName("hardening-test");
    const fixedNow = Date.parse("2026-12-06T14:00:00Z");

    // 1. Reserve without override first, then apply a principal_provider override mid-day.
    const r1 = await stub.reserveQuota({
      reservationId: "ov-1",
      principalId: "agent-ov",
      providerId: "exa",
      operation: "search",
      units: 2,
      principalDailyLimit: 100,
      providerDailyLimit: 100,
      nowMs: fixedNow,
    });
    expect(r1.allowed).toBe(true);
    expect(await stub.getReservationStatus("ov-1")).toBe("reserved");

    // Outcome update persists cleanly without refunding counters.
    await stub.markReservationOutcome("ov-1", "failed_upstream");
    expect(await stub.getReservationStatus("ov-1")).toBe("failed_upstream");

    // Mid-day principal_provider override of 2 immediately sees the 2 units already used today!
    const r2 = await stub.reserveQuota({
      reservationId: "ov-2",
      principalId: "agent-ov",
      providerId: "exa",
      operation: "search",
      units: 1,
      principalDailyLimit: 100,
      providerDailyLimit: 100,
      principalProviderDailyLimit: 2,
      nowMs: fixedNow,
    });
    expect(r2.allowed).toBe(false);
    if (!r2.allowed && !r2.conflict) {
      expect(r2.exceededScope).toBe("principal_provider");
      expect(r2.used).toBe(2);
      expect(r2.limit).toBe(2);
    }

    // 2. Duplicate reservationId with mismatched principal/provider/operation/units/date returns conflict: true.
    const mismatches = [
      {
        reservationId: "ov-1",
        principalId: "different-principal",
        providerId: "exa",
        operation: "search",
        units: 2,
        nowMs: fixedNow,
      },
      {
        reservationId: "ov-1",
        principalId: "agent-ov",
        providerId: "firecrawl",
        operation: "search",
        units: 2,
        nowMs: fixedNow,
      },
      {
        reservationId: "ov-1",
        principalId: "agent-ov",
        providerId: "exa",
        operation: "expand",
        units: 2,
        nowMs: fixedNow,
      },
      {
        reservationId: "ov-1",
        principalId: "agent-ov",
        providerId: "exa",
        operation: "search",
        units: 5,
        nowMs: fixedNow,
      },
      {
        reservationId: "ov-1",
        principalId: "agent-ov",
        providerId: "exa",
        operation: "search",
        units: 2,
        nowMs: Date.parse("2026-12-07T01:00:00Z"),
      },
    ];
    for (const bad of mismatches) {
      const res = await stub.reserveQuota({
        ...bad,
        principalDailyLimit: 100,
        providerDailyLimit: 100,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.conflict).toBe(true);
      }
    }

    // Counters were not mutated by any mismatched duplicate reservation.
    const snap = await stub.getUsageSnapshot("agent-ov", "exa", fixedNow);
    expect(snap.principalUsed).toBe(2);
    expect(snap.providerUsed).toBe(2);
    expect(snap.principalProviderUsed).toBe(2);

    // 3. Invalid limits (0, negative, NaN) are rejected strictly without mutating counters or crashing DO.
    const bad1 = await stub.reserveQuota({
      reservationId: "bad-limit-1",
      principalId: "agent-ov",
      providerId: "exa",
      operation: "search",
      units: 1,
      principalDailyLimit: 0,
      providerDailyLimit: 100,
      nowMs: fixedNow,
    });
    expect(bad1.allowed).toBe(false);
    if (!bad1.allowed && bad1.conflict) {
      expect(bad1.reason).toBe("invalid-parameters");
    }

    const bad2 = await stub.reserveQuota({
      reservationId: "bad-limit-2",
      principalId: "agent-ov",
      providerId: "exa",
      operation: "search",
      units: 1,
      principalDailyLimit: Number.NaN,
      providerDailyLimit: 100,
      nowMs: fixedNow,
    });
    expect(bad2.allowed).toBe(false);
    if (!bad2.allowed && bad2.conflict) {
      expect(bad2.reason).toBe("invalid-parameters");
    }
  });
});
