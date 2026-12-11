import {
  GATEWAY_LIMITS,
  delegationBodyHash,
  containsAnySecret,
  expandExecuteResponseSchema,
  gatewayExecuteRequestSchema,
  gatewayProviderIdSchema,
  normalizeSecrets,
  sanitizeOpportunitiesForGateway,
  searchExecuteResponseSchema,
  type ExpandExecuteResponse,
  type GatewayErrorCode,
  type GatewayErrorSource,
  type GatewayErrorUsage,
  type SearchExecuteResponse,
} from "@workspace/gateway-contracts";
import { LlmUpstreamError } from "@workspace/llm";
import { Hono } from "hono";
import { authorizeProviderOperation } from "../auth/authorize.js";
import { providerDailyQuotaFor, providerMaxTimeoutFor } from "../config.js";
import {
  CredentialResolutionError,
  createSecretsStoreCredentialResolver,
  type ProviderCredentials,
} from "../credentials/resolver.js";
import { jsonGatewayError } from "../http-error.js";
import {
  enforceExpensiveOperationRateLimit,
  enforcePrincipalTierRateLimit,
} from "../middleware/rate-limit.js";
import { readBoundedRequestJson } from "../middleware/request-context.js";
import { emitGatewayLog } from "../observability/logger.js";
import {
  findGatewayProvider,
  instantiateGatewayQueryExpander,
  instantiateGatewaySearchProvider,
  requiresUpstreamCredentials,
  resolveExecutionQuotaUnits,
  validateGatewaySearchInput,
} from "../providers/registry.js";
import {
  QuotaUnavailableError,
  createDurableObjectQuotaService,
} from "../quota/service.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

function mapPrimaryProviderError(params: {
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
  upstreamRequests: number;
  retries: number;
  serverTimedOut: boolean;
  clientAborted: boolean;
}): {
  gatewayCode: GatewayErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  source: GatewayErrorSource;
  usage: GatewayErrorUsage;
} {
  const upstreamDispatched = params.upstreamRequests > 0;
  const usage: GatewayErrorUsage = {
    upstreamDispatched,
    requests: params.upstreamRequests,
    retries: params.retries,
  };

  if (params.code === "cancelled") {
    if (params.serverTimedOut && !params.clientAborted) {
      return {
        gatewayCode: "PROVIDER_TIMEOUT",
        message: "Upstream provider request timed out.",
        retryable: true,
        source: "upstream",
        usage: {
          ...usage,
          ...(upstreamDispatched ? { uncertain: true } : {}),
        },
      };
    }
    return {
      gatewayCode: "REQUEST_CANCELLED",
      message: "Request was cancelled by caller.",
      retryable: false,
      source: "client",
      usage: {
        ...usage,
        ...(upstreamDispatched ? { uncertain: true } : {}),
      },
    };
  }

  switch (params.code) {
    case "unauthorized":
      return {
        gatewayCode: "PROVIDER_AUTH_FAILED",
        message: "Upstream provider authentication failed.",
        retryable: false,
        source: "upstream",
        usage,
      };
    case "timeout":
      return {
        gatewayCode: "PROVIDER_TIMEOUT",
        message: "Upstream provider request timed out.",
        retryable: true,
        ...(params.retryAfterMs !== undefined
          ? { retryAfterMs: params.retryAfterMs }
          : {}),
        source: "upstream",
        usage: {
          ...usage,
          ...(upstreamDispatched ? { uncertain: true } : {}),
        },
      };
    case "rate-limited":
      if (!params.retryable) {
        return {
          gatewayCode: "UPSTREAM_CREDIT_EXHAUSTED",
          message: "Upstream provider credit or billing limit reached.",
          retryable: false,
          ...(params.retryAfterMs !== undefined
            ? { retryAfterMs: params.retryAfterMs }
            : {}),
          source: "upstream",
          usage,
        };
      }
      return {
        gatewayCode: "UPSTREAM_RATE_LIMITED",
        message: "Upstream provider rate limit reached.",
        retryable: true,
        ...(params.retryAfterMs !== undefined
          ? { retryAfterMs: params.retryAfterMs }
          : {}),
        source: "upstream",
        usage,
      };
    case "invalid-request":
      if (upstreamDispatched) {
        return {
          gatewayCode: "UPSTREAM_INVALID_REQUEST",
          message: "Upstream provider rejected request parameters.",
          retryable: false,
          source: "upstream",
          usage,
        };
      }
      return {
        gatewayCode: "INVALID_REQUEST",
        message: "Provider rejected request parameters.",
        retryable: false,
        source: "gateway",
        usage,
      };
    case "unavailable":
      return {
        gatewayCode: "UPSTREAM_UNAVAILABLE",
        message: "Upstream provider is temporarily unavailable.",
        retryable: params.retryable,
        ...(params.retryAfterMs !== undefined
          ? { retryAfterMs: params.retryAfterMs }
          : {}),
        source: "upstream",
        usage,
      };
    case "invalid-response":
    default:
      return {
        gatewayCode: "UPSTREAM_INVALID_RESPONSE",
        message: "Upstream provider returned an invalid response.",
        retryable: false,
        source: "upstream",
        usage,
      };
  }
}

function mapLlmError(
  error: unknown,
  serverTimedOut: boolean,
  clientAborted: boolean,
): {
  gatewayCode: GatewayErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  source: GatewayErrorSource;
  usage: GatewayErrorUsage;
} {
  if (clientAborted && !serverTimedOut) {
    return {
      gatewayCode: "REQUEST_CANCELLED",
      message: "Request was cancelled by caller.",
      retryable: false,
      source: "client",
      usage: { upstreamDispatched: true, uncertain: true },
    };
  }
  if (serverTimedOut) {
    return {
      gatewayCode: "PROVIDER_TIMEOUT",
      message: "Upstream LLM request timed out.",
      retryable: true,
      source: "upstream",
      usage: { upstreamDispatched: true, uncertain: true },
    };
  }
  if (error instanceof LlmUpstreamError) {
    const usage: GatewayErrorUsage = {
      upstreamDispatched: error.upstreamDispatched,
      requests: error.upstreamDispatched ? 1 : 0,
      retries: 0,
    };
    switch (error.kind) {
      case "unauthorized":
        return {
          gatewayCode: "PROVIDER_AUTH_FAILED",
          message: "Upstream LLM authentication failed.",
          retryable: false,
          source: "upstream",
          usage,
        };
      case "credit-exhausted":
        return {
          gatewayCode: "UPSTREAM_CREDIT_EXHAUSTED",
          message: "Upstream LLM credit or billing limit reached.",
          retryable: false,
          retryAfterMs: error.retryAfterMs,
          source: "upstream",
          usage,
        };
      case "rate-limited":
        return {
          gatewayCode: "UPSTREAM_RATE_LIMITED",
          message: "Upstream LLM rate limit reached.",
          retryable: true,
          retryAfterMs: error.retryAfterMs,
          source: "upstream",
          usage,
        };
      case "timeout":
        return {
          gatewayCode: "PROVIDER_TIMEOUT",
          message: "Upstream LLM request timed out.",
          retryable: true,
          retryAfterMs: error.retryAfterMs,
          source: "upstream",
          usage: { ...usage, uncertain: error.upstreamDispatched },
        };
      case "invalid-request":
        return {
          gatewayCode: "UPSTREAM_INVALID_REQUEST",
          message: "Upstream LLM rejected request parameters.",
          retryable: false,
          source: "upstream",
          usage,
        };
      case "invalid-response":
        return {
          gatewayCode: "UPSTREAM_INVALID_RESPONSE",
          message: "Upstream LLM returned an invalid response.",
          retryable: false,
          source: "upstream",
          usage,
        };
      case "unavailable":
        return {
          gatewayCode: "UPSTREAM_UNAVAILABLE",
          message: "Upstream LLM is temporarily unavailable.",
          retryable: error.retryable,
          retryAfterMs: error.retryAfterMs,
          source: "upstream",
          usage,
        };
    }
  }
  return {
    gatewayCode: "UPSTREAM_FAILURE",
    message: "Upstream provider execution failed.",
    retryable: false,
    source: "upstream",
    usage: { upstreamDispatched: true, uncertain: true },
  };
}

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

    // Step 4: Enforce principal-specific rate-limit tier (standard vs restricted)
    // immediately after authentication so callers cannot bypass tier limits with
    // invalid payloads or authorization probes.
    const principalRlFailure = await enforcePrincipalTierRateLimit(
      c,
      principal,
      deps,
      { event: "gateway.execute.rate_limited" },
    );
    if (principalRlFailure) return principalRlFailure;

    // Step 5a: Validate providerId path parameter.
    const rawProviderId = c.req.param("providerId");
    const parsedProviderId = gatewayProviderIdSchema.safeParse(rawProviderId);
    if (!parsedProviderId.success) {
      return jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message: "Invalid provider identifier.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        event: "gateway.execute.invalid_provider",
        logSink: deps.logSink,
        now: deps.now,
      });
    }
    const providerId = parsedProviderId.data;

    // Step 5b: Read bounded JSON body and strictly validate against shared schema.
    const bodyRead = await readBoundedRequestJson(
      c.req.raw,
      GATEWAY_LIMITS.maxRequestBodyBytes,
    );
    if (!bodyRead.ok) {
      return jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message:
          bodyRead.reason === "too-large"
            ? "Request body exceeds maximum allowed size."
            : "Request body must be valid JSON.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        statusOverride: bodyRead.reason === "too-large" ? 413 : 400,
        provider: providerId,
        event: "gateway.execute.invalid_body",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    const now = deps.now ?? (() => new Date());
    const delegation = c.get("delegation");
    if (
      delegation &&
      (delegation.exp <= now().getTime() ||
        delegation.body !==
          (await delegationBodyHash(JSON.stringify(bodyRead.value))))
    ) {
      return jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Invalid delegation.",
        source: "gateway",
        event: "gateway.auth.delegation_mismatch",
        usage: { upstreamDispatched: false, requests: 0 },
        logSink: deps.logSink,
        now: deps.now,
      });
    }
    const parsedBody = gatewayExecuteRequestSchema.safeParse(bodyRead.value);
    if (!parsedBody.success) {
      return jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message: "Request payload failed schema validation.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        event: "gateway.execute.invalid_payload",
        logSink: deps.logSink,
        now: deps.now,
      });
    }
    const execRequest = parsedBody.data;
    const operation = execRequest.operation;
    const requestScope =
      execRequest.operation === "search"
        ? execRequest.input.unit?.group
        : undefined;

    // Step 6: Enforce authorization BEFORE expensive rate limits, credentials, quota, or upstream dispatch.
    const authz = authorizeProviderOperation(principal, providerId, operation);
    if (!authz.allowed) {
      return jsonGatewayError(c, {
        code: "AUTHORIZATION_FAILED",
        message:
          authz.reason === "provider-not-allowed"
            ? "Caller is not authorized to access this provider."
            : "Caller is not authorized to perform this operation.",
        source: "gateway",
        scope: requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        operation,
        event: "gateway.execute.forbidden",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    // Step 7: Validate server-side provider registration, operation support, and availability.
    const runtimeConfig = c.get("runtimeConfig");
    const entry = findGatewayProvider(providerId, runtimeConfig);
    if (!entry) {
      return jsonGatewayError(c, {
        code: "UNSUPPORTED_OPERATION",
        message: "Provider is not registered in this Gateway.",
        source: "gateway",
        scope: requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        operation,
        event: "gateway.execute.unknown_provider",
        logSink: deps.logSink,
        now: deps.now,
      });
    }
    if (!entry.operations.includes(operation)) {
      return jsonGatewayError(c, {
        code: "UNSUPPORTED_OPERATION",
        message: "Operation is not supported for this provider.",
        source: "gateway",
        scope: requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        operation,
        event: "gateway.execute.unsupported_operation",
        logSink: deps.logSink,
        now: deps.now,
      });
    }
    if (!entry.available) {
      return jsonGatewayError(c, {
        code: "PROVIDER_UNAVAILABLE",
        message:
          entry.unavailableReason ?? "Provider is currently unavailable.",
        source: "gateway",
        scope: requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        operation,
        event: "gateway.execute.provider_unavailable",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    // Step 8: Additional burst protection for expensive providers and LLM expansion.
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

    // Step 9: Strictly validate provider options, cursor, execution unit, or LLM model allowlist
    // BEFORE resolving secrets or reserving authoritative quota.
    if (execRequest.operation === "search") {
      try {
        validateGatewaySearchInput({
          providerId,
          input: execRequest.input,
          fetchImpl,
          now,
        });
      } catch {
        return jsonGatewayError(c, {
          code: "INVALID_REQUEST",
          message: "Invalid provider options or pagination parameters.",
          source: "gateway",
          scope: requestScope,
          usage: { upstreamDispatched: false, requests: 0 },
          provider: providerId,
          operation,
          event: "gateway.execute.invalid_options",
          logSink: deps.logSink,
          now: deps.now,
        });
      }
    } else if (execRequest.operation === "expand") {
      if (
        !runtimeConfig.llmPolicy ||
        !runtimeConfig.llmPolicy.allowedModels.includes(execRequest.input.model)
      ) {
        return jsonGatewayError(c, {
          code: "INVALID_REQUEST",
          message: "Requested LLM model is not permitted.",
          source: "gateway",
          usage: { upstreamDispatched: false, requests: 0 },
          provider: providerId,
          operation,
          event: "gateway.execute.disallowed_model",
          logSink: deps.logSink,
          now: deps.now,
        });
      }
    }

    // Step 10: Resolve upstream credentials strictly on demand for this authorized provider.
    const needsCreds =
      execRequest.operation === "expand" ||
      requiresUpstreamCredentials(providerId, execRequest.input.options);
    let credentials: ProviderCredentials = { kind: "none", values: {} };
    if (needsCreds) {
      const resolver =
        deps.credentialResolver ??
        createSecretsStoreCredentialResolver(
          c.env as unknown as Record<string, unknown>,
        );
      try {
        credentials = await resolver.resolve(providerId);
      } catch (error) {
        const message =
          error instanceof CredentialResolutionError &&
          error.code === "unsupported-auth"
            ? "Provider authentication mechanism is not supported in Gateway mode."
            : "Required provider credentials are unavailable.";
        return jsonGatewayError(c, {
          code: "PROVIDER_UNAVAILABLE",
          message,
          retryable: false,
          source: "gateway",
          scope: requestScope,
          usage: { upstreamDispatched: false, requests: 0 },
          provider: providerId,
          operation,
          event: "gateway.execute.credential_unavailable",
          logSink: deps.logSink,
          now: deps.now,
        });
      }
    }

    // Step 11: Atomically reserve global daily quota via SQLite-backed Durable Object (fail closed).
    const quotaUnits = resolveExecutionQuotaUnits({
      config: runtimeConfig,
      providerId,
      operation,
      ...(execRequest.operation === "search"
        ? {
            options: execRequest.input.options,
            limit: execRequest.input.limit,
          }
        : {}),
    });
    const quotaService =
      deps.quotaService ??
      createDurableObjectQuotaService(c.env.QUOTA_COORDINATOR);

    let reservation;
    try {
      if (delegation && delegation.exp <= now().getTime()) {
        return jsonGatewayError(c, {
          code: "AUTHENTICATION_FAILED",
          message: "Delegation expired.",
          source: "gateway",
          event: "gateway.auth.expired",
          usage: { upstreamDispatched: false, requests: 0 },
          logSink: deps.logSink,
          now: deps.now,
        });
      }
      reservation = await quotaService.reserve({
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
    } catch (error) {
      if (error instanceof QuotaUnavailableError) {
        return jsonGatewayError(c, {
          code: "PROVIDER_UNAVAILABLE",
          message: "Quota enforcement service is unavailable.",
          retryable: true,
          source: "gateway",
          scope: requestScope,
          usage: { upstreamDispatched: false, requests: 0 },
          provider: providerId,
          operation,
          event: "gateway.execute.quota_unavailable",
          logSink: deps.logSink,
          now: deps.now,
        });
      }
      return jsonGatewayError(c, {
        code: "INTERNAL_ERROR",
        message: "Failed to reserve execution quota.",
        retryable: false,
        source: "gateway",
        scope: requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        operation,
        event: "gateway.execute.quota_error",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    if (!reservation.allowed) {
      if (reservation.conflict) {
        return jsonGatewayError(c, {
          code: "INTERNAL_ERROR",
          message: "Quota reservation conflict detected.",
          retryable: false,
          source: "gateway",
          scope: requestScope,
          usage: { upstreamDispatched: false, requests: 0 },
          provider: providerId,
          operation,
          event: "gateway.execute.quota_conflict",
          logSink: deps.logSink,
          now: deps.now,
        });
      }
      return jsonGatewayError(c, {
        code: "QUOTA_EXCEEDED",
        message: "Daily execution quota exceeded.",
        retryable: false,
        retryAfterMs: reservation.retryAfterSeconds * 1000,
        source: "gateway",
        scope: requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        operation,
        event: "gateway.execute.quota_exceeded",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    // Step 12: Execute provider operation under bounded server-enforced per-provider timeout.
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
      ...Object.values(credentials.values),
      c.get("rawToken"),
    ]);

    const upstreamStartedAtMs = now().getTime();
    try {
      if (execRequest.operation === "search") {
        const adapter = instantiateGatewaySearchProvider({
          providerId,
          options: execRequest.input.options,
          credentials,
          fetchImpl,
          now,
        });

        const page = await adapter.searchPage(execRequest.input.query, {
          cursor: execRequest.input.cursor,
          limit: Math.min(execRequest.input.limit, GATEWAY_LIMITS.maxPageSize),
          signal: executionSignal,
          timeoutMs: effectiveTimeoutMs,
          ...(execRequest.input.unit !== undefined
            ? { unit: execRequest.input.unit }
            : {}),
        });
        const upstreamDurationMs = Math.max(
          0,
          now().getTime() - upstreamStartedAtMs,
        );

        // Step 13: Sanitize and check for secret leakage across opportunities, searchableContent, and cursor.
        const sanitized = sanitizeOpportunitiesForGateway(
          page.opportunities,
          secretMaterial,
        );
        const safeNextCursor =
          page.nextCursor !== null &&
          !containsAnySecret(page.nextCursor, secretMaterial)
            ? page.nextCursor
            : null;
        const safeErrors = page.errors.map((issue) => ({
          provider: issue.provider,
          code: issue.code,
          message: "Provider " + issue.code,
          retryable: issue.retryable,
          ...(issue.retryAfterMs !== undefined
            ? { retryAfterMs: issue.retryAfterMs }
            : {}),
          ...(issue.scope !== undefined
            ? { scope: issue.scope }
            : requestScope !== undefined
              ? { scope: requestScope }
              : {}),
        }));
        if (sanitized.redactedCount > 0) {
          if (!safeErrors.some((e) => e.code === "invalid-response")) {
            safeErrors.push({
              provider: providerId,
              code: "invalid-response",
              message: "Provider invalid-response",
              retryable: false,
              ...(requestScope !== undefined ? { scope: requestScope } : {}),
            });
          }
        }

        // If upstream failed completely with zero valid opportunities and no continuation cursor,
        // return a normalized Gateway error envelope preserving full semantic metadata.
        if (
          sanitized.opportunities.length === 0 &&
          safeErrors.length > 0 &&
          safeNextCursor === null
        ) {
          await quotaService.markOutcome(requestId, "failed_upstream");
          const primary = safeErrors[0]!;
          const mapped = mapPrimaryProviderError({
            code: primary.code,
            retryable: primary.retryable,
            retryAfterMs: primary.retryAfterMs,
            upstreamRequests: page.usage.requests,
            retries: page.usage.retries,
            serverTimedOut: timeoutController.signal.aborted,
            clientAborted: c.req.raw.signal.aborted,
          });
          return jsonGatewayError(c, {
            code: mapped.gatewayCode,
            message: mapped.message,
            retryable: mapped.retryable,
            retryAfterMs: mapped.retryAfterMs,
            source: mapped.source,
            scope: primary.scope ?? requestScope,
            ...(mapped.gatewayCode === "PROVIDER_TIMEOUT"
              ? { timeoutStage: "upstream_provider" as const }
              : {}),
            timeoutMs: effectiveTimeoutMs,
            upstreamDurationMs,
            usage: mapped.usage,
            provider: providerId,
            operation,
            quotaUnits,
            upstreamRequests: page.usage.requests,
            event: "gateway.execute.upstream_error",
            logSink: deps.logSink,
            now: deps.now,
          });
        }

        const durationMs = Math.max(0, now().getTime() - c.get("startedAtMs"));
        const responseEnvelope: SearchExecuteResponse = {
          requestId,
          provider: providerId,
          operation: "search",
          data: {
            opportunities: sanitized.opportunities,
            nextCursor: safeNextCursor,
            errors: safeErrors,
            usage: page.usage,
            ...(Object.keys(sanitized.searchableContents).length > 0
              ? { searchableContents: sanitized.searchableContents }
              : {}),
          },
          metadata: {
            durationMs,
            upstreamDurationMs,
            timeoutMs: effectiveTimeoutMs,
            quotaUnits,
          },
        };

        // Validate outgoing success envelope against the shared schema and check secret isolation.
        const validatedResponse =
          searchExecuteResponseSchema.safeParse(responseEnvelope);
        if (
          !validatedResponse.success ||
          containsAnySecret(validatedResponse.data, secretMaterial)
        ) {
          await quotaService.markOutcome(requestId, "failed_upstream");
          return jsonGatewayError(c, {
            code: "UPSTREAM_INVALID_RESPONSE",
            message: "Provider response failed Gateway output validation.",
            retryable: false,
            source: "upstream",
            scope: requestScope,
            timeoutMs: effectiveTimeoutMs,
            upstreamDurationMs,
            usage: {
              upstreamDispatched: page.usage.requests > 0,
              requests: page.usage.requests,
              retries: page.usage.retries,
            },
            provider: providerId,
            operation,
            quotaUnits,
            upstreamRequests: page.usage.requests,
            event: "gateway.execute.invalid_output",
            logSink: deps.logSink,
            now: deps.now,
          });
        }

        const serialized = JSON.stringify(validatedResponse.data);
        const serializedBytes = new TextEncoder().encode(serialized).byteLength;
        if (serializedBytes > GATEWAY_LIMITS.maxResponseBodyBytes) {
          await quotaService.markOutcome(requestId, "failed_upstream");
          return jsonGatewayError(c, {
            code: "UPSTREAM_INVALID_RESPONSE",
            message: "Provider response exceeded Gateway response size limit.",
            retryable: false,
            source: "upstream",
            scope: requestScope,
            timeoutMs: effectiveTimeoutMs,
            upstreamDurationMs,
            usage: {
              upstreamDispatched: page.usage.requests > 0,
              requests: page.usage.requests,
              retries: page.usage.retries,
            },
            provider: providerId,
            operation,
            quotaUnits,
            upstreamRequests: page.usage.requests,
            event: "gateway.execute.response_too_large",
            logSink: deps.logSink,
            now: deps.now,
          });
        }

        await quotaService.markOutcome(requestId, "completed");

        emitGatewayLog(
          {
            event: "gateway.execute",
            requestId,
            ...(c.get("correlationId")
              ? { correlationId: c.get("correlationId") }
              : {}),
            principalId: principal.id,
            provider: providerId,
            operation,
            status: 200,
            durationMs,
            upstreamDurationMs,
            timeoutMs: effectiveTimeoutMs,
            quotaUnits,
            upstreamRequests: page.usage.requests,
            retryCount: page.usage.retries,
            opportunityCount: sanitized.opportunities.length,
          },
          deps.logSink,
        );

        return new Response(serialized, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "X-Request-Id": requestId,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      // Bounded LLM query expansion path (only when explicitly enabled by server config).
      const expander = instantiateGatewayQueryExpander({
        config: runtimeConfig,
        model: execRequest.input.model,
        credentials,
        fetchImpl,
      });
      const expanded = await expander.expand(execRequest.input.query, {
        model: execRequest.input.model,
        signal: executionSignal,
      });
      const upstreamDurationMs = Math.max(
        0,
        now().getTime() - upstreamStartedAtMs,
      );

      const safeQueries = expanded.queries.filter(
        (q) => !containsAnySecret(q, secretMaterial),
      );
      const safeUsage =
        expanded.usage !== undefined &&
        !containsAnySecret(expanded.usage, secretMaterial)
          ? expanded.usage
          : undefined;
      const durationMs = Math.max(0, now().getTime() - c.get("startedAtMs"));
      const responseEnvelope: ExpandExecuteResponse = {
        requestId,
        provider: providerId,
        operation: "expand",
        data: {
          queries: safeQueries,
          ...(safeUsage !== undefined ? { usage: safeUsage } : {}),
        },
        metadata: {
          durationMs,
          upstreamDurationMs,
          timeoutMs: effectiveTimeoutMs,
          quotaUnits,
        },
      };

      // Validate outgoing expand response against schema, size limit, and secret isolation.
      const validatedExpand =
        expandExecuteResponseSchema.safeParse(responseEnvelope);
      if (
        !validatedExpand.success ||
        containsAnySecret(validatedExpand.data, secretMaterial)
      ) {
        await quotaService.markOutcome(requestId, "failed_upstream");
        return jsonGatewayError(c, {
          code: "UPSTREAM_INVALID_RESPONSE",
          message: "LLM expansion response failed Gateway output validation.",
          retryable: false,
          source: "upstream",
          timeoutMs: effectiveTimeoutMs,
          upstreamDurationMs,
          usage: { upstreamDispatched: true, requests: 1, retries: 0 },
          provider: providerId,
          operation,
          quotaUnits,
          upstreamRequests: 1,
          event: "gateway.execute.invalid_output",
          logSink: deps.logSink,
          now: deps.now,
        });
      }

      const serializedExpand = JSON.stringify(validatedExpand.data);
      const serializedExpandBytes = new TextEncoder().encode(
        serializedExpand,
      ).byteLength;
      if (serializedExpandBytes > GATEWAY_LIMITS.maxResponseBodyBytes) {
        await quotaService.markOutcome(requestId, "failed_upstream");
        return jsonGatewayError(c, {
          code: "UPSTREAM_INVALID_RESPONSE",
          message: "LLM response exceeded Gateway response size limit.",
          retryable: false,
          source: "upstream",
          timeoutMs: effectiveTimeoutMs,
          upstreamDurationMs,
          usage: { upstreamDispatched: true, requests: 1, retries: 0 },
          provider: providerId,
          operation,
          quotaUnits,
          upstreamRequests: 1,
          event: "gateway.execute.response_too_large",
          logSink: deps.logSink,
          now: deps.now,
        });
      }

      await quotaService.markOutcome(requestId, "completed");
      emitGatewayLog(
        {
          event: "gateway.execute",
          requestId,
          ...(c.get("correlationId")
            ? { correlationId: c.get("correlationId") }
            : {}),
          principalId: principal.id,
          provider: providerId,
          operation,
          status: 200,
          durationMs,
          upstreamDurationMs,
          timeoutMs: effectiveTimeoutMs,
          quotaUnits,
          upstreamRequests: 1,
        },
        deps.logSink,
      );

      return new Response(serializedExpand, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Request-Id": requestId,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (error) {
      await quotaService.markOutcome(requestId, "failed_upstream");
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
        quotaUnits,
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
