import {
  GATEWAY_LIMITS,
  containsAnySecret,
  gatewayExecuteRequestSchema,
  gatewayProviderIdSchema,
  normalizeSecrets,
  sanitizeOpportunitiesForGateway,
  type ExpandExecuteResponse,
  type GatewayErrorCode,
  type SearchExecuteResponse,
} from "@workspace/gateway-contracts";
import { Hono } from "hono";
import { authorizeProviderOperation } from "../auth/authorize.js";
import { providerDailyQuotaFor, quotaUnitsForOperation } from "../config.js";
import {
  CredentialResolutionError,
  createSecretsStoreCredentialResolver,
  type ProviderCredentials,
} from "../credentials/resolver.js";
import { jsonGatewayError } from "../http-error.js";
import { checkEdgeRateLimit } from "../middleware/rate-limit.js";
import { readBoundedRequestJson } from "../middleware/request-context.js";
import { emitGatewayLog } from "../observability/logger.js";
import {
  findGatewayProvider,
  instantiateGatewayQueryExpander,
  instantiateGatewaySearchProvider,
  requiresUpstreamCredentials,
} from "../providers/registry.js";
import {
  QuotaUnavailableError,
  createDurableObjectQuotaService,
} from "../quota/service.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

function mapPrimaryProviderError(
  code: string,
  retryable: boolean,
  retryAfterMs?: number,
): {
  gatewayCode: GatewayErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
} {
  switch (code) {
    case "unauthorized":
      return {
        gatewayCode: "PROVIDER_AUTH_FAILED",
        message: "Upstream provider authentication failed.",
        retryable: false,
      };
    case "timeout":
      return {
        gatewayCode: "PROVIDER_TIMEOUT",
        message: "Upstream provider request timed out.",
        retryable: true,
      };
    case "rate-limited":
      return {
        gatewayCode: "UPSTREAM_FAILURE",
        message: "Upstream provider rate limit or credit limit reached.",
        retryable,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    case "invalid-request":
      return {
        gatewayCode: "INVALID_REQUEST",
        message: "Provider rejected request parameters.",
        retryable: false,
      };
    case "cancelled":
      return {
        gatewayCode: "PROVIDER_TIMEOUT",
        message: "Request was cancelled.",
        retryable: false,
      };
    case "unavailable":
      return {
        gatewayCode: "PROVIDER_UNAVAILABLE",
        message: "Upstream provider is temporarily unavailable.",
        retryable,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    default:
      return {
        gatewayCode: "UPSTREAM_FAILURE",
        message: "Upstream provider returned an invalid response.",
        retryable: false,
      };
  }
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
        event: "gateway.execute.unauthenticated",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    // Step 4a: Validate providerId path parameter.
    const rawProviderId = c.req.param("providerId");
    const parsedProviderId = gatewayProviderIdSchema.safeParse(rawProviderId);
    if (!parsedProviderId.success) {
      return jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message: "Invalid provider identifier.",
        event: "gateway.execute.invalid_provider",
        logSink: deps.logSink,
        now: deps.now,
      });
    }
    const providerId = parsedProviderId.data;

    // Step 4b: Read bounded JSON body and strictly validate against shared schema.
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
        statusOverride: bodyRead.reason === "too-large" ? 413 : 400,
        provider: providerId,
        event: "gateway.execute.invalid_body",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    const parsedBody = gatewayExecuteRequestSchema.safeParse(bodyRead.value);
    if (!parsedBody.success) {
      return jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message: "Request payload failed schema validation.",
        provider: providerId,
        event: "gateway.execute.invalid_payload",
        logSink: deps.logSink,
        now: deps.now,
      });
    }
    const execRequest = parsedBody.data;
    const operation = execRequest.operation;

    // Step 5: Enforce authorization BEFORE rate limits, credentials, quota, or upstream dispatch.
    const authz = authorizeProviderOperation(principal, providerId, operation);
    if (!authz.allowed) {
      return jsonGatewayError(c, {
        code: "AUTHORIZATION_FAILED",
        message:
          authz.reason === "provider-not-allowed"
            ? "Caller is not authorized to access this provider."
            : "Caller is not authorized to perform this operation.",
        provider: providerId,
        operation,
        event: "gateway.execute.forbidden",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    // Step 6: Edge rate limiting (standard principal limit + expensive operation limit).
    const standardRl = await checkEdgeRateLimit(
      c.env.RL_PRINCIPAL_STANDARD,
      `principal:${principal.id}`,
      60_000,
    );
    if (!standardRl.allowed) {
      return jsonGatewayError(c, {
        code: "RATE_LIMIT_EXCEEDED",
        message: "Principal rate limit exceeded.",
        retryable: true,
        retryAfterMs: standardRl.retryAfterMs,
        provider: providerId,
        operation,
        event: "gateway.execute.rate_limited",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    // Step 7: Validate server-side provider registration, operation support, and configuration.
    const runtimeConfig = c.get("runtimeConfig");
    const entry = findGatewayProvider(providerId, runtimeConfig);
    if (!entry) {
      return jsonGatewayError(c, {
        code: "UNSUPPORTED_OPERATION",
        message: "Provider is not registered in this Gateway.",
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
        provider: providerId,
        operation,
        event: "gateway.execute.provider_unavailable",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    if (entry.expensive || operation === "expand") {
      const expensiveRl = await checkEdgeRateLimit(
        c.env.RL_PRINCIPAL_EXPENSIVE,
        `principal:${principal.id}:${providerId}`,
        60_000,
      );
      if (!expensiveRl.allowed) {
        return jsonGatewayError(c, {
          code: "RATE_LIMIT_EXCEEDED",
          message: "Provider burst rate limit exceeded.",
          retryable: true,
          retryAfterMs: expensiveRl.retryAfterMs,
          provider: providerId,
          operation,
          event: "gateway.execute.rate_limited_expensive",
          logSink: deps.logSink,
          now: deps.now,
        });
      }
    }

    const fetchImpl = deps.fetch ?? fetch;
    const now = deps.now ?? (() => new Date());

    // Pre-validate provider options or LLM model allowlist before resolving secrets or reserving quota.
    if (execRequest.operation === "search") {
      try {
        instantiateGatewaySearchProvider({
          providerId,
          options: execRequest.input.options,
          credentials: { kind: "none", values: {} },
          fetchImpl,
          now,
        });
      } catch {
        return jsonGatewayError(c, {
          code: "INVALID_REQUEST",
          message: "Invalid provider options.",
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
          provider: providerId,
          operation,
          event: "gateway.execute.disallowed_model",
          logSink: deps.logSink,
          now: deps.now,
        });
      }
    }

    // Step 8: Resolve upstream credentials strictly on demand for this authorized provider.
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
          provider: providerId,
          operation,
          event: "gateway.execute.credential_unavailable",
          logSink: deps.logSink,
          now: deps.now,
        });
      }
    }

    // Step 9: Atomically reserve global daily quota via SQLite-backed Durable Object (fail closed).
    const quotaUnits = quotaUnitsForOperation(runtimeConfig, operation);
    const quotaService =
      deps.quotaService ??
      createDurableObjectQuotaService(c.env.QUOTA_COORDINATOR);

    let reservation;
    try {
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
        provider: providerId,
        operation,
        event: "gateway.execute.quota_error",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    if (!reservation.allowed) {
      return jsonGatewayError(c, {
        code: "QUOTA_EXCEEDED",
        message: "Daily execution quota exceeded.",
        retryable: false,
        retryAfterMs: reservation.retryAfterSeconds * 1000,
        provider: providerId,
        operation,
        event: "gateway.execute.quota_exceeded",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    // Step 10: Execute provider operation under bounded server-enforced timeout.
    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(),
      runtimeConfig.maxTimeoutMs,
    );
    const executionSignal = AbortSignal.any([
      c.req.raw.signal,
      timeoutController.signal,
    ]);

    const secretMaterial = normalizeSecrets([
      ...Object.values(credentials.values),
      c.get("rawToken"),
    ]);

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
          ...(execRequest.input.unit !== undefined
            ? { unit: execRequest.input.unit }
            : {}),
        });

        // Step 11: Sanitize and check for secret leakage across opportunities, searchableContent, and cursor.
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
          ...(issue.scope !== undefined ? { scope: issue.scope } : {}),
        }));
        if (sanitized.redactedCount > 0) {
          if (!safeErrors.some((e) => e.code === "invalid-response")) {
            safeErrors.push({
              provider: providerId,
              code: "invalid-response",
              message: "Provider invalid-response",
              retryable: false,
            });
          }
        }

        // If upstream failed completely with zero valid opportunities, return a normalized Gateway error envelope.
        if (sanitized.opportunities.length === 0 && safeErrors.length > 0) {
          await quotaService.markOutcome(requestId, "failed_upstream");
          const primary = safeErrors[0]!;
          const mapped = mapPrimaryProviderError(
            primary.code,
            primary.retryable,
            primary.retryAfterMs,
          );
          return jsonGatewayError(c, {
            code: mapped.gatewayCode,
            message: mapped.message,
            retryable: mapped.retryable,
            retryAfterMs: mapped.retryAfterMs,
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
            quotaUnits,
          },
        };

        const serialized = JSON.stringify(responseEnvelope);
        const serializedBytes = new TextEncoder().encode(serialized).byteLength;
        if (serializedBytes > GATEWAY_LIMITS.maxResponseBodyBytes) {
          await quotaService.markOutcome(requestId, "failed_upstream");
          return jsonGatewayError(c, {
            code: "UPSTREAM_FAILURE",
            message: "Provider response exceeded Gateway response size limit.",
            retryable: false,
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
            principalId: principal.id,
            provider: providerId,
            operation,
            status: 200,
            durationMs,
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

      const safeQueries = expanded.queries.filter(
        (q) => !containsAnySecret(q, secretMaterial),
      );
      const durationMs = Math.max(0, now().getTime() - c.get("startedAtMs"));
      const responseEnvelope: ExpandExecuteResponse = {
        requestId,
        provider: providerId,
        operation: "expand",
        data: {
          queries: safeQueries,
          ...(expanded.usage !== undefined ? { usage: expanded.usage } : {}),
        },
        metadata: {
          durationMs,
          quotaUnits,
        },
      };

      await quotaService.markOutcome(requestId, "completed");
      emitGatewayLog(
        {
          event: "gateway.execute",
          requestId,
          principalId: principal.id,
          provider: providerId,
          operation,
          status: 200,
          durationMs,
          quotaUnits,
          upstreamRequests: 1,
        },
        deps.logSink,
      );

      return c.json(responseEnvelope, 200);
    } catch {
      await quotaService.markOutcome(requestId, "failed_upstream");
      const timedOut = timeoutController.signal.aborted;
      return jsonGatewayError(c, {
        code: timedOut ? "PROVIDER_TIMEOUT" : "UPSTREAM_FAILURE",
        message: timedOut
          ? "Upstream provider request timed out."
          : "Upstream provider execution failed.",
        retryable: timedOut,
        provider: providerId,
        operation,
        quotaUnits,
        upstreamRequests: 1,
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
