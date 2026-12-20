import type {
  QuotaExceededScope,
  QuotaReservationInput,
  QuotaReservationResult,
} from "./coordinator.js";

export const RETENTION_DAYS = 7;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

type ExistingReservationRow = {
  bucket_date: string;
  principal_id: string;
  provider_id: string;
  operation: string;
  units: number;
};

export interface QuotaTimeWindow {
  readonly nowMs: number;
  readonly nowIso: string;
  readonly bucketDate: string;
  readonly resetAt: string;
  readonly retryAfterSeconds: number;
}

export function utcBucketDate(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function nextUtcMidnightMs(nowMs: number): number {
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

export function cutoffBucketDate(nowMs: number, retentionDays: number): string {
  return new Date(nowMs - retentionDays * ONE_DAY_MS)
    .toISOString()
    .slice(0, 10);
}

export function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function buildQuotaTimeWindow(rawNowMs?: number): QuotaTimeWindow {
  const nowMs =
    typeof rawNowMs === "number" && Number.isFinite(rawNowMs)
      ? rawNowMs
      : Date.now();
  const resetMs = nextUtcMidnightMs(nowMs);
  return {
    nowMs,
    nowIso: new Date(nowMs).toISOString(),
    bucketDate: utcBucketDate(nowMs),
    resetAt: new Date(resetMs).toISOString(),
    retryAfterSeconds: Math.max(1, Math.ceil((resetMs - nowMs) / 1000)),
  };
}

export function hasValidReservationInput(
  input: QuotaReservationInput,
): boolean {
  const hasIds =
    Boolean(input.reservationId?.trim()) &&
    Boolean(input.principalId?.trim()) &&
    Boolean(input.providerId?.trim()) &&
    Boolean(input.operation?.trim());
  const hasValidLimits =
    isPositiveSafeInt(input.units) &&
    isPositiveSafeInt(input.principalDailyLimit) &&
    isPositiveSafeInt(input.providerDailyLimit) &&
    (input.principalProviderDailyLimit === undefined ||
      isPositiveSafeInt(input.principalProviderDailyLimit));
  return hasIds && hasValidLimits;
}

export function readUsedUnits(
  sql: SqlStorage,
  bucketDate: string,
  scopeType: string,
  scopeKey: string,
): number {
  const rows = sql
    .exec<{ used_units: number }>(
      "SELECT used_units FROM quota_counters WHERE bucket_date = ? AND scope_type = ? AND scope_key = ?",
      bucketDate,
      scopeType,
      scopeKey,
    )
    .toArray();
  return rows[0]?.used_units ?? 0;
}

interface CounterIncrement {
  readonly bucketDate: string;
  readonly scopeType: string;
  readonly scopeKey: string;
  readonly units: number;
  readonly nowIso: string;
}

function incrementCounterUnits(sql: SqlStorage, inc: CounterIncrement): number {
  sql.exec(
    `INSERT INTO quota_counters (bucket_date, scope_type, scope_key, used_units, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (bucket_date, scope_type, scope_key)
     DO UPDATE SET used_units = used_units + excluded.used_units, updated_at = excluded.updated_at`,
    inc.bucketDate,
    inc.scopeType,
    inc.scopeKey,
    inc.units,
    inc.nowIso,
  );
  return readUsedUnits(sql, inc.bucketDate, inc.scopeType, inc.scopeKey);
}

function buildAllowedResult(
  input: QuotaReservationInput,
  bucketDate: string,
  resetAt: string,
  alreadyReserved: boolean,
  usage: { principal: number; provider: number; pair: number },
): QuotaReservationResult {
  return {
    allowed: true,
    alreadyReserved,
    bucketDate,
    resetAt,
    principalRemaining: Math.max(
      0,
      input.principalDailyLimit - usage.principal,
    ),
    providerRemaining: Math.max(0, input.providerDailyLimit - usage.provider),
    ...(input.principalProviderDailyLimit !== undefined
      ? {
          principalProviderRemaining: Math.max(
            0,
            input.principalProviderDailyLimit - usage.pair,
          ),
        }
      : {}),
  };
}

function buildExceededResult(
  exceededScope: QuotaExceededScope,
  window: QuotaTimeWindow,
  limit: number,
  used: number,
): QuotaReservationResult {
  return {
    allowed: false,
    exceededScope,
    bucketDate: window.bucketDate,
    resetAt: window.resetAt,
    retryAfterSeconds: window.retryAfterSeconds,
    limit,
    used,
  };
}

function evaluateExistingReservation(
  prior: ExistingReservationRow,
  input: QuotaReservationInput,
  window: QuotaTimeWindow,
  usage: { principal: number; provider: number; pair: number },
): QuotaReservationResult {
  const matches =
    prior.bucket_date === window.bucketDate &&
    prior.principal_id === input.principalId &&
    prior.provider_id === input.providerId &&
    prior.operation === input.operation &&
    prior.units === input.units;
  if (!matches) {
    return {
      allowed: false,
      conflict: true,
      reason: "reservation-parameter-mismatch",
      bucketDate: prior.bucket_date,
    };
  }
  return buildAllowedResult(
    input,
    prior.bucket_date,
    window.resetAt,
    true,
    usage,
  );
}

function checkQuotaLimits(
  input: QuotaReservationInput,
  window: QuotaTimeWindow,
  usage: { principal: number; provider: number; pair: number },
): QuotaReservationResult | null {
  if (usage.principal + input.units > input.principalDailyLimit) {
    return buildExceededResult(
      "principal",
      window,
      input.principalDailyLimit,
      usage.principal,
    );
  }
  if (usage.provider + input.units > input.providerDailyLimit) {
    return buildExceededResult(
      "provider",
      window,
      input.providerDailyLimit,
      usage.provider,
    );
  }
  if (
    input.principalProviderDailyLimit !== undefined &&
    usage.pair + input.units > input.principalProviderDailyLimit
  ) {
    return buildExceededResult(
      "principal_provider",
      window,
      input.principalProviderDailyLimit,
      usage.pair,
    );
  }
  return null;
}

function commitReservation(
  sql: SqlStorage,
  input: QuotaReservationInput,
  window: QuotaTimeWindow,
  pairKey: string,
): QuotaReservationResult {
  const base = {
    bucketDate: window.bucketDate,
    units: input.units,
    nowIso: window.nowIso,
  };
  // Always track principal_provider usage so mid-day policy overrides see full daily usage.
  const nextUsage = {
    principal: incrementCounterUnits(sql, {
      ...base,
      scopeType: "principal",
      scopeKey: input.principalId,
    }),
    provider: incrementCounterUnits(sql, {
      ...base,
      scopeType: "provider",
      scopeKey: input.providerId,
    }),
    pair: incrementCounterUnits(sql, {
      ...base,
      scopeType: "principal_provider",
      scopeKey: pairKey,
    }),
  };
  sql.exec(
    `INSERT INTO quota_reservations (
      reservation_id, bucket_date, principal_id, provider_id, operation, units, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?)`,
    input.reservationId,
    window.bucketDate,
    input.principalId,
    input.providerId,
    input.operation,
    input.units,
    window.nowIso,
  );
  return buildAllowedResult(
    input,
    window.bucketDate,
    window.resetAt,
    false,
    nextUsage,
  );
}

export function runReserveTransaction(
  sql: SqlStorage,
  input: QuotaReservationInput,
  window: QuotaTimeWindow,
): QuotaReservationResult {
  const pairKey = `${input.principalId}:${input.providerId}`;
  const existing = sql
    .exec<ExistingReservationRow>(
      "SELECT bucket_date, principal_id, provider_id, operation, units FROM quota_reservations WHERE reservation_id = ?",
      input.reservationId,
    )
    .toArray();
  const usage = {
    principal: readUsedUnits(
      sql,
      window.bucketDate,
      "principal",
      input.principalId,
    ),
    provider: readUsedUnits(
      sql,
      window.bucketDate,
      "provider",
      input.providerId,
    ),
    pair: readUsedUnits(sql, window.bucketDate, "principal_provider", pairKey),
  };
  if (existing.length > 0) {
    return evaluateExistingReservation(existing[0]!, input, window, usage);
  }
  const exceeded = checkQuotaLimits(input, window, usage);
  if (exceeded) return exceeded;
  return commitReservation(sql, input, window, pairKey);
}

export function runPruneTransaction(
  sql: SqlStorage,
  cutoff: string,
): { deletedCounters: number; deletedReservations: number } {
  const deletedCounters =
    sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) as count FROM quota_counters WHERE bucket_date < ?",
        cutoff,
      )
      .toArray()[0]?.count ?? 0;
  const deletedReservations =
    sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) as count FROM quota_reservations WHERE bucket_date < ?",
        cutoff,
      )
      .toArray()[0]?.count ?? 0;

  sql.exec("DELETE FROM quota_counters WHERE bucket_date < ?", cutoff);
  sql.exec("DELETE FROM quota_reservations WHERE bucket_date < ?", cutoff);
  return { deletedCounters, deletedReservations };
}

export function countRemainingRows(sql: SqlStorage): number {
  const counters =
    sql
      .exec<{ count: number }>("SELECT COUNT(*) as count FROM quota_counters")
      .toArray()[0]?.count ?? 0;
  const reservations =
    sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) as count FROM quota_reservations",
      )
      .toArray()[0]?.count ?? 0;
  return counters + reservations;
}
