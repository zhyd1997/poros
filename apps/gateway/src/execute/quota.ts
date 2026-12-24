import type { Context } from "hono";
import { providerDailyQuotaFor } from "../config.js";
import { jsonGatewayError } from "../http-error.js";
import { resolveExecutionQuotaUnits } from "../providers/registry.js";
import {
  QuotaUnavailableError,
  createDurableObjectQuotaService,
  type QuotaService,
} from "../quota/service.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";
import type { ParsedExecuteContext } from "./parse-request.js";

export interface QuotaReservationHandle {
  readonly quotaUnits: number;
  readonly markOutcome: (
    outcome: Parameters<QuotaService["markOutcome"]>[1],
  ) => Promise<void>;
}

export type ReserveQuotaResult =
  | { readonly ok: true; readonly handle: QuotaReservationHandle }
  | { readonly ok: false; readonly response: Response };

function mapQuotaFailureResponse(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
  ctx: ParsedExecuteContext,
  reason: {
    readonly code: "PROVIDER_UNAVAILABLE" | "INTERNAL_ERROR" | "QUOTA_EXCEEDED";
    readonly message: string;
    readonly retryable: boolean;
    readonly event: string;
    readonly retryAfterMs?: number;
  },
): Response {
  return jsonGatewayError(c, {
    ...reason,
    source: "gateway",
    scope: ctx.requestScope,
    usage: { upstreamDispatched: false, requests: 0 },
    provider: ctx.providerId,
    operation: ctx.operation,
    logSink: deps.logSink,
    now: deps.now,
  });
}

function buildReservationHandle(
  quotaService: QuotaService,
  requestId: string,
  quotaUnits: number,
): QuotaReservationHandle {
  let settled = false;
  return {
    quotaUnits,
    markOutcome: async (outcome) => {
      if (settled) return;
      settled = true;
      await quotaService.markOutcome(requestId, outcome);
    },
  };
}

function mapDeniedReservation(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
  ctx: ParsedExecuteContext,
  reservation: {
    readonly conflict?: boolean;
    readonly retryAfterSeconds?: number;
  },
): Response {
  return mapQuotaFailureResponse(
    c,
    deps,
    ctx,
    reservation.conflict
      ? {
          code: "INTERNAL_ERROR",
          message: "Quota reservation conflict detected.",
          retryable: false,
          event: "gateway.execute.quota_conflict",
        }
      : {
          code: "QUOTA_EXCEEDED",
          message: "Daily execution quota exceeded.",
          retryable: false,
          retryAfterMs: (reservation.retryAfterSeconds ?? 60) * 1000,
          event: "gateway.execute.quota_exceeded",
        },
  );
}

/**
 * Single reservation owner per execution attempt: computes authoritative quota
 * units, re-checks delegation expiry, atomically reserves daily quota, and
 * exposes one `markOutcome` finalizer for the attempt.
 */
export async function reserveExecutionQuota(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
  ctx: ParsedExecuteContext,
): Promise<ReserveQuotaResult> {
  const { requestId, principal, providerId, execRequest, operation, now } = ctx;
  if (ctx.delegation && ctx.delegation.exp <= now().getTime()) {
    return {
      ok: false,
      response: jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Delegation expired.",
        source: "gateway",
        event: "gateway.auth.expired",
        usage: { upstreamDispatched: false, requests: 0 },
        logSink: deps.logSink,
        now: deps.now,
      }),
    };
  }
  const runtimeConfig = c.get("runtimeConfig");
  const quotaUnits = resolveExecutionQuotaUnits({
    config: runtimeConfig,
    providerId,
    operation,
    ...(execRequest.operation === "search"
      ? {
          options: execRequest.input.options,
          followUp: execRequest.input.followUp,
          limit: execRequest.input.limit,
        }
      : {}),
  });
  const quotaService: QuotaService =
    deps.quotaService ??
    createDurableObjectQuotaService(c.env.QUOTA_COORDINATOR);
  try {
    const reservation = await quotaService.reserve({
      reservationId: requestId,
      principalId: principal.id,
      providerId,
      operation,
      units: quotaUnits,
      principalDailyLimit: principal.dailyQuotaUnits,
      providerDailyLimit: providerDailyQuotaFor(runtimeConfig, providerId),
      principalProviderDailyLimit:
        principal.providerDailyQuotaOverrides[providerId],
      nowMs: now().getTime(),
    });
    if (reservation.allowed) {
      return {
        ok: true,
        handle: buildReservationHandle(quotaService, requestId, quotaUnits),
      };
    }
    return {
      ok: false,
      response: mapDeniedReservation(c, deps, ctx, reservation),
    };
  } catch (error) {
    const unavailable = error instanceof QuotaUnavailableError;
    return {
      ok: false,
      response: mapQuotaFailureResponse(c, deps, ctx, {
        code: unavailable ? "PROVIDER_UNAVAILABLE" : "INTERNAL_ERROR",
        message: unavailable
          ? "Quota enforcement service is unavailable."
          : "Failed to reserve execution quota.",
        retryable: unavailable,
        event: unavailable
          ? "gateway.execute.quota_unavailable"
          : "gateway.execute.quota_error",
      }),
    };
  }
}
