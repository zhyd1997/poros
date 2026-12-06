import { DurableObject } from "cloudflare:workers";

export interface QuotaReservationInput {
  readonly reservationId: string;
  readonly principalId: string;
  readonly providerId: string;
  readonly operation: string;
  readonly units: number;
  readonly principalDailyLimit: number;
  readonly providerDailyLimit: number;
  readonly principalProviderDailyLimit?: number;
  /** Optional deterministic UTC timestamp (ISO or ms) injected in tests. */
  readonly nowMs?: number;
}

export type QuotaExceededScope =
  | "principal"
  | "provider"
  | "principal_provider";

export type QuotaReservationResult =
  | {
      readonly allowed: true;
      readonly alreadyReserved: boolean;
      readonly bucketDate: string;
      readonly resetAt: string;
      readonly principalRemaining: number;
      readonly providerRemaining: number;
    }
  | {
      readonly allowed: false;
      readonly exceededScope: QuotaExceededScope;
      readonly bucketDate: string;
      readonly resetAt: string;
      readonly retryAfterSeconds: number;
      readonly limit: number;
      readonly used: number;
    };

export interface QuotaUsageSnapshot {
  readonly bucketDate: string;
  readonly principalUsed: number;
  readonly providerUsed: number;
  readonly reservationCount: number;
}

const RETENTION_DAYS = 7;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function utcBucketDate(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function nextUtcMidnightMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );
}

function cutoffBucketDate(nowMs: number, retentionDays: number): string {
  return new Date(nowMs - retentionDays * ONE_DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/**
 * Authoritative SQLite-backed Durable Object for global daily quota enforcement
 * across all Cloudflare Worker edge locations.
 *
 * All limit checks and counter increments run synchronously inside
 * `this.ctx.storage.transactionSync()` so concurrent bursts cannot race past
 * per-principal or per-provider shared daily ceilings.
 */
export class QuotaCoordinator extends DurableObject<CloudflareBindings> {
  constructor(ctx: DurableObjectState, env: CloudflareBindings) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS quota_counters (
          bucket_date TEXT NOT NULL,
          scope_type TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          used_units INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (bucket_date, scope_type, scope_key)
        );
      `);
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS quota_reservations (
          reservation_id TEXT PRIMARY KEY,
          bucket_date TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          units INTEGER NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      this.ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_quota_reservations_date
          ON quota_reservations (bucket_date);
      `);
    });
  }

  #readUsed(bucketDate: string, scopeType: string, scopeKey: string): number {
    const rows = this.ctx.storage.sql
      .exec<{ used_units: number }>(
        "SELECT used_units FROM quota_counters WHERE bucket_date = ? AND scope_type = ? AND scope_key = ?",
        bucketDate,
        scopeType,
        scopeKey,
      )
      .toArray();
    return rows[0]?.used_units ?? 0;
  }

  #incrementCounter(
    bucketDate: string,
    scopeType: string,
    scopeKey: string,
    units: number,
    nowIso: string,
  ): number {
    this.ctx.storage.sql.exec(
      `INSERT INTO quota_counters (bucket_date, scope_type, scope_key, used_units, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (bucket_date, scope_type, scope_key)
       DO UPDATE SET used_units = used_units + excluded.used_units, updated_at = excluded.updated_at`,
      bucketDate,
      scopeType,
      scopeKey,
      units,
      nowIso,
    );
    return this.#readUsed(bucketDate, scopeType, scopeKey);
  }

  async reserveQuota(
    input: QuotaReservationInput,
  ): Promise<QuotaReservationResult> {
    if (
      !input.reservationId ||
      !input.principalId ||
      !input.providerId ||
      !Number.isSafeInteger(input.units) ||
      input.units < 1
    ) {
      throw new Error("Invalid quota reservation parameters");
    }

    const nowMs =
      typeof input.nowMs === "number" && Number.isFinite(input.nowMs)
        ? input.nowMs
        : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const bucketDate = utcBucketDate(nowMs);
    const resetMs = nextUtcMidnightMs(nowMs);
    const resetAt = new Date(resetMs).toISOString();
    const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - nowMs) / 1000));

    const result = this.ctx.storage.transactionSync(
      (): QuotaReservationResult => {
        const existing = this.ctx.storage.sql
          .exec<{ bucket_date: string }>(
            "SELECT bucket_date FROM quota_reservations WHERE reservation_id = ?",
            input.reservationId,
          )
          .toArray();

        const principalUsed = this.#readUsed(
          bucketDate,
          "principal",
          input.principalId,
        );
        const providerUsed = this.#readUsed(
          bucketDate,
          "provider",
          input.providerId,
        );

        if (existing.length > 0) {
          return {
            allowed: true,
            alreadyReserved: true,
            bucketDate: existing[0]!.bucket_date,
            resetAt,
            principalRemaining: Math.max(
              0,
              input.principalDailyLimit - principalUsed,
            ),
            providerRemaining: Math.max(
              0,
              input.providerDailyLimit - providerUsed,
            ),
          };
        }

        if (principalUsed + input.units > input.principalDailyLimit) {
          return {
            allowed: false,
            exceededScope: "principal",
            bucketDate,
            resetAt,
            retryAfterSeconds,
            limit: input.principalDailyLimit,
            used: principalUsed,
          };
        }

        if (providerUsed + input.units > input.providerDailyLimit) {
          return {
            allowed: false,
            exceededScope: "provider",
            bucketDate,
            resetAt,
            retryAfterSeconds,
            limit: input.providerDailyLimit,
            used: providerUsed,
          };
        }

        const pairKey = `${input.principalId}:${input.providerId}`;
        if (input.principalProviderDailyLimit !== undefined) {
          const pairUsed = this.#readUsed(
            bucketDate,
            "principal_provider",
            pairKey,
          );
          if (pairUsed + input.units > input.principalProviderDailyLimit) {
            return {
              allowed: false,
              exceededScope: "principal_provider",
              bucketDate,
              resetAt,
              retryAfterSeconds,
              limit: input.principalProviderDailyLimit,
              used: pairUsed,
            };
          }
        }

        const nextPrincipalUsed = this.#incrementCounter(
          bucketDate,
          "principal",
          input.principalId,
          input.units,
          nowIso,
        );
        const nextProviderUsed = this.#incrementCounter(
          bucketDate,
          "provider",
          input.providerId,
          input.units,
          nowIso,
        );
        if (input.principalProviderDailyLimit !== undefined) {
          this.#incrementCounter(
            bucketDate,
            "principal_provider",
            pairKey,
            input.units,
            nowIso,
          );
        }

        this.ctx.storage.sql.exec(
          `INSERT INTO quota_reservations (
            reservation_id, bucket_date, principal_id, provider_id, operation, units, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?)`,
          input.reservationId,
          bucketDate,
          input.principalId,
          input.providerId,
          input.operation,
          input.units,
          nowIso,
        );

        return {
          allowed: true,
          alreadyReserved: false,
          bucketDate,
          resetAt,
          principalRemaining: Math.max(
            0,
            input.principalDailyLimit - nextPrincipalUsed,
          ),
          providerRemaining: Math.max(
            0,
            input.providerDailyLimit - nextProviderUsed,
          ),
        };
      },
    );

    // Ensure a bounded retention cleanup alarm is scheduled without delaying reservations.
    const existingAlarm = await this.ctx.storage.getAlarm();
    if (existingAlarm === null) {
      await this.ctx.storage.setAlarm(nextUtcMidnightMs(nowMs) + 60_000);
    }

    return result;
  }

  /**
   * Record execution outcome for accounting visibility. Intentionally never
   * refunds uncertain upstream attempts that may already have incurred charges.
   */
  async markReservationOutcome(
    reservationId: string,
    status: "completed" | "failed_upstream",
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE quota_reservations SET status = ? WHERE reservation_id = ?",
      status,
      reservationId,
    );
  }

  async getUsageSnapshot(
    principalId: string,
    providerId: string,
    nowMs = Date.now(),
  ): Promise<QuotaUsageSnapshot> {
    const bucketDate = utcBucketDate(nowMs);
    const principalUsed = this.#readUsed(bucketDate, "principal", principalId);
    const providerUsed = this.#readUsed(bucketDate, "provider", providerId);
    const countRows = this.ctx.storage.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) as count FROM quota_reservations",
      )
      .toArray();
    return {
      bucketDate,
      principalUsed,
      providerUsed,
      reservationCount: countRows[0]?.count ?? 0,
    };
  }

  async pruneExpiredRecords(
    nowMs = Date.now(),
    retentionDays = RETENTION_DAYS,
  ): Promise<{ deletedCounters: number; deletedReservations: number }> {
    const cutoff = cutoffBucketDate(nowMs, retentionDays);
    return this.ctx.storage.transactionSync(() => {
      const countersCount =
        this.ctx.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) as count FROM quota_counters WHERE bucket_date < ?",
            cutoff,
          )
          .toArray()[0]?.count ?? 0;
      const reservationsCount =
        this.ctx.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) as count FROM quota_reservations WHERE bucket_date < ?",
            cutoff,
          )
          .toArray()[0]?.count ?? 0;

      this.ctx.storage.sql.exec(
        "DELETE FROM quota_counters WHERE bucket_date < ?",
        cutoff,
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM quota_reservations WHERE bucket_date < ?",
        cutoff,
      );

      return {
        deletedCounters: countersCount,
        deletedReservations: reservationsCount,
      };
    });
  }

  override async alarm(): Promise<void> {
    await this.pruneExpiredRecords(Date.now(), RETENTION_DAYS);
  }
}
