import type {
  GatewayExecuteRequest,
  GatewayOperation,
} from "@workspace/gateway-contracts";
import type { Context } from "hono";
import type { AuthenticatedPrincipal } from "../auth/principals.js";
import { providerDailyQuotaFor, type GatewayRuntimeConfig } from "../config.js";
import { jsonGatewayError } from "../http-error.js";
import { resolveExecutionQuotaUnits } from "../providers/registry.js";
import {
  QuotaUnavailableError,
  createDurableObjectQuotaService,
  type QuotaService,
} from "../quota/service.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export type ReservedExecuteQuota =
  | { readonly ok: false; readonly response: Response }
  | {
      readonly ok: true;
      readonly quotaService: QuotaService;
      readonly quotaUnits: number;
    };

export async function reserveExecuteQuota(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly runtimeConfig: GatewayRuntimeConfig;
  readonly principal: AuthenticatedPrincipal;
  readonly providerId: string;
  readonly operation: GatewayOperation;
  readonly execRequest: GatewayExecuteRequest;
  readonly requestScope?: string;
  readonly requestId: string;
  readonly now: () => Date;
}): Promise<ReservedExecuteQuota> {
  const quotaUnits = resolveExecutionQuotaUnits({
    config: params.runtimeConfig,
    providerId: params.providerId,
    operation: params.operation,
    ...(params.execRequest.operation === "search"
      ? {
          options: params.execRequest.input.options,
          limit: params.execRequest.input.limit,
        }
      : {}),
  });
  const quotaService =
    params.deps.quotaService ??
    createDurableObjectQuotaService(params.c.env.QUOTA_COORDINATOR);

  try {
    const delegation = params.c.get("delegation");
    if (delegation && delegation.exp <= params.now().getTime()) {
      return {
        ok: false,
        response: jsonGatewayError(params.c, {
          code: "AUTHENTICATION_FAILED",
          message: "Delegation expired.",
          source: "gateway",
          event: "gateway.auth.expired",
          usage: { upstreamDispatched: false, requests: 0 },
          logSink: params.deps.logSink,
          now: params.deps.now,
        }),
      };
    }
    const reservation = await quotaService.reserve({
      reservationId: params.requestId,
      principalId: params.principal.id,
      providerId: params.providerId,
      operation: params.operation,
      units: quotaUnits,
      principalDailyLimit: params.principal.dailyQuotaUnits,
      providerDailyLimit: providerDailyQuotaFor(
        params.runtimeConfig,
        params.providerId,
      ),
      principalProviderDailyLimit:
        params.principal.providerDailyQuotaOverrides[params.providerId],
      nowMs: params.now().getTime(),
    });
    if (!reservation.allowed) {
      if (reservation.conflict) {
        return {
          ok: false,
          response: jsonGatewayError(params.c, {
            code: "INTERNAL_ERROR",
            message: "Quota reservation conflict detected.",
            retryable: false,
            source: "gateway",
            scope: params.requestScope,
            usage: { upstreamDispatched: false, requests: 0 },
            provider: params.providerId,
            operation: params.operation,
            event: "gateway.execute.quota_conflict",
            logSink: params.deps.logSink,
            now: params.deps.now,
          }),
        };
      }
      return {
        ok: false,
        response: jsonGatewayError(params.c, {
          code: "QUOTA_EXCEEDED",
          message: "Daily execution quota exceeded.",
          retryable: false,
          retryAfterMs: reservation.retryAfterSeconds * 1000,
          source: "gateway",
          scope: params.requestScope,
          usage: { upstreamDispatched: false, requests: 0 },
          provider: params.providerId,
          operation: params.operation,
          event: "gateway.execute.quota_exceeded",
          logSink: params.deps.logSink,
          now: params.deps.now,
        }),
      };
    }
    return { ok: true, quotaService, quotaUnits };
  } catch (error) {
    if (error instanceof QuotaUnavailableError) {
      return {
        ok: false,
        response: jsonGatewayError(params.c, {
          code: "PROVIDER_UNAVAILABLE",
          message: "Quota enforcement service is unavailable.",
          retryable: true,
          source: "gateway",
          scope: params.requestScope,
          usage: { upstreamDispatched: false, requests: 0 },
          provider: params.providerId,
          operation: params.operation,
          event: "gateway.execute.quota_unavailable",
          logSink: params.deps.logSink,
          now: params.deps.now,
        }),
      };
    }
    return {
      ok: false,
      response: jsonGatewayError(params.c, {
        code: "INTERNAL_ERROR",
        message: "Failed to reserve execution quota.",
        retryable: false,
        source: "gateway",
        scope: params.requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: params.providerId,
        operation: params.operation,
        event: "gateway.execute.quota_error",
        logSink: params.deps.logSink,
        now: params.deps.now,
      }),
    };
  }
}

export async function recordExecuteOutcome(
  quotaService: QuotaService,
  reservationId: string,
  status: "completed" | "failed_upstream",
): Promise<void> {
  await quotaService.markOutcome(reservationId, status);
}
