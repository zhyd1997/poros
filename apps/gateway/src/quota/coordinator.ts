import { DurableObject } from "cloudflare:workers";
import {
  RETENTION_DAYS,
  buildQuotaTimeWindow,
  countRemainingRows,
  cutoffBucketDate,
  hasValidReservationInput,
  isPositiveSafeInt,
  nextUtcMidnightMs,
  readUsedUnits,
  runPruneTransaction,
  runReserveTransaction,
  utcBucketDate,
} from "./coordinator-helpers.js";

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
      readonly principalProviderRemaining?: number;
    }
  | {
      readonly allowed: false;
      readonly conflict?: false;
      readonly exceededScope: QuotaExceededScope;
      readonly bucketDate: string;
      readonly resetAt: string;
      readonly retryAfterSeconds: number;
      readonly limit: number;
      readonly used: number;
    }
  | {
      readonly allowed: false;
      readonly conflict: true;
      readonly reason: "reservation-parameter-mismatch" | "invalid-parameters";
      readonly bucketDate: string;
    };

export interface QuotaUsageSnapshot {
  readonly bucketDate: string;
  readonly principalUsed: number;
  readonly providerUsed: number;
  readonly principalProviderUsed: number;
  readonly reservationCount: number;
}

/**
 * Authoritative SQLite-backed Durable Object for global daily quota enforcement
 * across all Cloudflare Worker edge locations.
 *
 * All limit checks and counter increments run synchronously inside
 * `this.ctx.storage.transactionSync()` so concurrent bursts cannot race past
 * per-principal, per-provider, or per-principal-per-provider daily ceilings.
 *
 * Internal reservation idempotency is keyed strictly by `(reservationId,
 * bucketDate, principalId, providerId, operation, units)` and never implies
 * end-to-end HTTP request idempotency.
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

  async reserveQuota(
    input: QuotaReservationInput,
  ): Promise<QuotaReservationResult> {
    const window = buildQuotaTimeWindow(input.nowMs);
    if (!hasValidReservationInput(input)) {
      return {
        allowed: false,
        conflict: true,
        reason: "invalid-parameters",
        bucketDate: window.bucketDate,
      };
    }

    const result = this.ctx.storage.transactionSync(() =>
      runReserveTransaction(this.ctx.storage.sql, input, window),
    );

    // Ensure a bounded retention cleanup alarm is scheduled without delaying reservations.
    const existingAlarm = await this.ctx.storage.getAlarm();
    if (existingAlarm === null) {
      await this.ctx.storage.setAlarm(nextUtcMidnightMs(window.nowMs) + 60_000);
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
    if (!reservationId?.trim()) return;
    this.ctx.storage.sql.exec(
      "UPDATE quota_reservations SET status = ? WHERE reservation_id = ?",
      status,
      reservationId,
    );
  }

  async getReservationStatus(reservationId: string): Promise<string | null> {
    const rows = this.ctx.storage.sql
      .exec<{ status: string }>(
        "SELECT status FROM quota_reservations WHERE reservation_id = ?",
        reservationId,
      )
      .toArray();
    return rows[0]?.status ?? null;
  }

  async getUsageSnapshot(
    principalId: string,
    providerId: string,
    nowMs = Date.now(),
  ): Promise<QuotaUsageSnapshot> {
    const sql = this.ctx.storage.sql;
    const bucketDate = utcBucketDate(nowMs);
    const countRows = sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) as count FROM quota_reservations",
      )
      .toArray();
    return {
      bucketDate,
      principalUsed: readUsedUnits(sql, bucketDate, "principal", principalId),
      providerUsed: readUsedUnits(sql, bucketDate, "provider", providerId),
      principalProviderUsed: readUsedUnits(
        sql,
        bucketDate,
        "principal_provider",
        `${principalId}:${providerId}`,
      ),
      reservationCount: countRows[0]?.count ?? 0,
    };
  }

  async pruneExpiredRecords(
    nowMs = Date.now(),
    retentionDays = RETENTION_DAYS,
  ): Promise<{ deletedCounters: number; deletedReservations: number }> {
    if (!isPositiveSafeInt(retentionDays)) {
      throw new Error("Invalid retentionDays parameter");
    }
    const cutoff = cutoffBucketDate(nowMs, retentionDays);
    return this.ctx.storage.transactionSync(() =>
      runPruneTransaction(this.ctx.storage.sql, cutoff),
    );
  }

  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    await this.pruneExpiredRecords(nowMs, RETENTION_DAYS);

    // Reschedule cleanup only while unexpired rows remain so idle DOs eventually go quiet.
    if (countRemainingRows(this.ctx.storage.sql) > 0) {
      await this.ctx.storage.setAlarm(nextUtcMidnightMs(nowMs) + 60_000);
    }
  }
}
