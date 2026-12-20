import { normalizeSecrets } from "@workspace/gateway-contracts";
import { Hono } from "hono";
import { providerMaxTimeoutFor } from "../config.js";
import { rejectUnauthorizedOperation } from "../execute/authorize-operation.js";
import { resolveExecuteCredentials } from "../execute/credentials.js";
import {
  dispatchExpandAttempt,
  dispatchSearchAttempt,
} from "../execute/dispatch.js";
import { mapLlmError } from "../execute/errors.js";
import { parseExecuteRequest } from "../execute/parse-request.js";
import { recordExecuteOutcome, reserveExecuteQuota } from "../execute/quota.js";
import {
  translateExpandResponse,
  translateSearchResponse,
} from "../execute/response.js";
import {
  validateOperationInput,
  validateProviderOperation,
} from "../execute/validate-operation.js";
import { jsonGatewayError } from "../http-error.js";
import {
  enforceExpensiveOperationRateLimit,
  enforcePrincipalTierRateLimit,
} from "../middleware/rate-limit.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export function createExecuteRoute(deps: GatewayRuntimeDeps) {
  const route = new Hono<GatewayAppEnv>();

  route.post("/:providerId/execute", async (c) => {
    const requestId = c.get("requestId");
    const principal = c.get("principal");
    if (!principal) {
      return jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Authentication failed.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        event: "gateway.execute.unauthenticated",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    const principalRlFailure = await enforcePrincipalTierRateLimit(
      c,
      principal,
      deps,
      { event: "gateway.execute.rate_limited" },
    );
    if (principalRlFailure) return principalRlFailure;

    const parsed = await parseExecuteRequest(c, deps);
    if (!parsed.ok) return parsed.response;
    const { providerId, execRequest, operation, requestScope } = parsed;

    const unauthorized = rejectUnauthorizedOperation({
      c,
      deps,
      principal,
      providerId,
      operation,
      requestScope,
    });
    if (unauthorized) return unauthorized;

    const runtimeConfig = c.get("runtimeConfig");
    const validatedProvider = validateProviderOperation({
      c,
      deps,
      runtimeConfig,
      providerId,
      operation,
      requestScope,
    });
    if (!validatedProvider.ok) return validatedProvider.response;
    const entry = validatedProvider.entry;

    if (entry.expensive || operation === "expand") {
      const expensiveRlFailure = await enforceExpensiveOperationRateLimit(
        c,
        principal,
        providerId,
        operation,
        deps,
      );
      if (expensiveRlFailure) return expensiveRlFailure;
    }

    const fetchImpl = deps.fetch ?? fetch;
    const now = deps.now ?? (() => new Date());
    const invalidInput = validateOperationInput({
      c,
      deps,
      runtimeConfig,
      providerId,
      operation,
      execRequest,
      requestScope,
      fetchImpl,
      now,
    });
    if (invalidInput) return invalidInput;

    const credentials = await resolveExecuteCredentials({
      c,
      deps,
      providerId,
      operation,
      execRequest,
      requestScope,
    });
    if (!credentials.ok) return credentials.response;

    const reserved = await reserveExecuteQuota({
      c,
      deps,
      runtimeConfig,
      principal,
      providerId,
      operation,
      execRequest,
      requestScope,
      requestId,
      now,
    });
    if (!reserved.ok) return reserved.response;

    const providerTimeoutCeilingMs = providerMaxTimeoutFor(
      runtimeConfig,
      providerId,
    );
    const requestedTimeoutMs =
      execRequest.operation === "search"
        ? execRequest.input.timeoutMs
        : undefined;
    const effectiveTimeoutMs = Math.max(
      100,
      Math.min(
        providerTimeoutCeilingMs,
        requestedTimeoutMs ?? providerTimeoutCeilingMs,
      ),
    );
    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(),
      effectiveTimeoutMs,
    );
    const delegation = c.get("delegation");
    const delegationRemainingMs = delegation
      ? delegation.exp - now().getTime()
      : undefined;
    const executionSignal = AbortSignal.any([
      ...(delegationRemainingMs !== undefined
        ? [
            delegationRemainingMs <= 0
              ? AbortSignal.abort()
              : AbortSignal.timeout(delegationRemainingMs),
          ]
        : []),
      c.req.raw.signal,
      timeoutController.signal,
    ]);

    const secretMaterial = normalizeSecrets([
      ...Object.values(credentials.credentials.values),
      c.get("rawToken"),
    ]);

    const upstreamStartedAtMs = now().getTime();
    try {
      if (execRequest.operation === "search") {
        const page = await dispatchSearchAttempt({
          execRequest,
          providerId,
          credentials: credentials.credentials,
          fetchImpl,
          now,
          signal: executionSignal,
          timeoutMs: effectiveTimeoutMs,
        });
        const upstreamDurationMs = Math.max(
          0,
          now().getTime() - upstreamStartedAtMs,
        );
        return translateSearchResponse({
          c,
          deps,
          quotaService: reserved.quotaService,
          requestId,
          principalId: principal.id,
          providerId,
          operation,
          requestScope,
          page,
          secretMaterial,
          quotaUnits: reserved.quotaUnits,
          effectiveTimeoutMs,
          upstreamDurationMs,
          timeoutAborted: timeoutController.signal.aborted,
          clientAborted: c.req.raw.signal.aborted,
          now,
        });
      }

      const expanded = await dispatchExpandAttempt({
        execRequest,
        runtimeConfig,
        credentials: credentials.credentials,
        fetchImpl,
        signal: executionSignal,
      });
      const upstreamDurationMs = Math.max(
        0,
        now().getTime() - upstreamStartedAtMs,
      );
      return translateExpandResponse({
        c,
        deps,
        quotaService: reserved.quotaService,
        requestId,
        principalId: principal.id,
        providerId,
        operation,
        expanded,
        secretMaterial,
        quotaUnits: reserved.quotaUnits,
        effectiveTimeoutMs,
        upstreamDurationMs,
        now,
      });
    } catch (error) {
      await recordExecuteOutcome(
        reserved.quotaService,
        requestId,
        "failed_upstream",
      );
      const upstreamDurationMs = Math.max(
        0,
        now().getTime() - upstreamStartedAtMs,
      );
      const mapped = mapLlmError(
        error,
        timeoutController.signal.aborted,
        c.req.raw.signal.aborted,
      );
      return jsonGatewayError(c, {
        code: mapped.gatewayCode,
        message: mapped.message,
        retryable: mapped.retryable,
        retryAfterMs: mapped.retryAfterMs,
        source: mapped.source,
        scope: requestScope,
        ...(mapped.gatewayCode === "PROVIDER_TIMEOUT"
          ? { timeoutStage: "upstream_provider" as const }
          : {}),
        timeoutMs: effectiveTimeoutMs,
        upstreamDurationMs,
        usage: mapped.usage,
        provider: providerId,
        operation,
        quotaUnits: reserved.quotaUnits,
        upstreamRequests:
          mapped.usage.requests ?? (mapped.usage.upstreamDispatched ? 1 : 0),
        event: "gateway.execute.failed",
        logSink: deps.logSink,
        now: deps.now,
      });
    } finally {
      clearTimeout(timer);
    }
  });

  return route;
}
