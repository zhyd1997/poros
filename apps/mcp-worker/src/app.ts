import { modeAuthenticator, registerOAuth, challenge } from "./oauth.js";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  POROS_VERSION,
  createAgentRuntime,
  createRequestLifecycle,
  raceWithSignal,
  type AgentRuntimeAuthMetadata,
  type RequestLifecycle,
} from "@workspace/agent-runtime";
import { Hono, type Context } from "hono";
import { createPorosMcpServer } from "poros-mcp";
import {
  type McpAuthResult,
  type McpAuthTransportContext,
  type McpRequestAuthenticator,
} from "./auth.js";
import { resolveMcpIdentity } from "./identity.js";
import {
  OAUTH_SCOPE_SEARCH,
  searchInsufficientScopeChallenge,
} from "./oauth-provider.js";
import {
  createRequestHygieneMiddleware,
  emitMcpLog,
  enforcePrincipalRateLimit,
  enforceUnauthenticatedRateLimit,
  jsonMcpError,
} from "./middleware/security.js";
import {
  NULL_BODY_STATUSES,
  consumeBoundedMcpResponse,
  readBoundedRequestBody,
} from "./stream.js";
import {
  GatewayTransportResolutionError,
  resolveGatewayTransport,
} from "./transport.js";
import type {
  AuthenticatedMcpCaller,
  McpAuthMode,
  McpWorkerAppEnv,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "./types.js";

function resolveWorkerAuthMetadata(
  authMode: McpAuthMode,
  caller: AuthenticatedMcpCaller,
): AgentRuntimeAuthMetadata {
  const oauthSupported = authMode !== "bearer";
  const scheme = caller.scopes ? "oauth" : "bearer-token";
  const oauthExtensionBoundary =
    authMode === "bearer"
      ? "Bearer token authentication is handled by the MCP Worker. OAuth is disabled for this deployment."
      : authMode === "oauth"
        ? "OAuth 2.1 authentication is handled by the MCP Worker. Authorized requests use short-lived signed delegation to the Gateway."
        : "OAuth 2.1 and allowlisted legacy Bearer token authentication are handled by the MCP Worker. OAuth-authorized requests use short-lived signed delegation to the Gateway.";
  return {
    required: true,
    scheme,
    credentialSource: "http-authorization-header",
    oauthSupported,
    oauthExtensionBoundary,
  };
}

export interface CreateMcpWorkerAppOptions extends McpWorkerRuntimeDeps {
  readonly authenticator?: McpRequestAuthenticator;
  /**
   * Optional override for the SDK's `createMcpHandler` (used by tests to
   * observe exact-once cleanup or inject synthetic response streams).
   */
  readonly createMcpHandlerFn?: typeof createMcpHandler;
  /**
   * Optional Streamable HTTP response mode forwarded to `createMcpHandler`
   * (defaults to `"auto"`).
   */
  readonly responseMode?: "auto" | "json" | "sse";
}

function lifecycleAbortResponse(
  c: Context<McpWorkerAppEnv>,
  lifecycle: RequestLifecycle,
  stage: string,
  deps: McpWorkerRuntimeDeps,
): Response {
  if (lifecycle.isCallerCancelled()) {
    return jsonMcpError(c, {
      status: 408,
      code: "REQUEST_CANCELLED",
      message: "Request was cancelled by caller.",
      event: `mcp.${stage}.cancelled`,
      failureKind: "cancelled",
      deps,
    });
  }
  return jsonMcpError(c, {
    status: 504,
    code: "REQUEST_TIMEOUT",
    message: "MCP request exceeded configured lifecycle deadline.",
    event: `mcp.${stage}.timeout`,
    failureKind: "timeout",
    deps,
  });
}

function createPerRequestTransportResolver(
  c: Context<McpWorkerAppEnv>,
  deps: McpWorkerRuntimeDeps,
): () => ResolvedGatewayTransport {
  let cached: ResolvedGatewayTransport | undefined;
  return () => {
    if (!cached) {
      cached = resolveGatewayTransport(c.env, c.get("config"), deps);
    }
    return cached;
  };
}

async function runBoundedAuth(
  authenticator: McpRequestAuthenticator,
  request: Request,
  c: Context<McpWorkerAppEnv>,
  lifecycle: RequestLifecycle,
  deps: McpWorkerRuntimeDeps,
  transportContext: McpAuthTransportContext,
): Promise<McpAuthResult> {
  const config = c.get("config");
  try {
    return await raceWithSignal(
      authenticator.authenticate(
        request,
        config,
        deps,
        lifecycle,
        transportContext,
      ),
      lifecycle.signal,
    );
  } catch {
    if (lifecycle.isCallerCancelled()) {
      return {
        ok: false,
        status: 408,
        code: "REQUEST_CANCELLED",
        message: "Request was cancelled during authentication.",
        reasonEvent: "mcp.auth.cancelled",
        failureKind: "cancelled",
      };
    }
    if (lifecycle.isTimedOut()) {
      return {
        ok: false,
        status: 504,
        code: "REQUEST_TIMEOUT",
        message: "Request exceeded deadline during authentication.",
        reasonEvent: "mcp.auth.timeout",
        failureKind: "timeout",
      };
    }
    return {
      ok: false,
      status: 503,
      code: "GATEWAY_UNAVAILABLE",
      message: "Unable to verify credentials with Poros Gateway.",
      reasonEvent: "mcp.auth.gateway_unavailable",
      failureKind: "transport_error",
    };
  }
}

export function createMcpWorkerApp(options: CreateMcpWorkerAppOptions = {}) {
  const authenticator = options.authenticator ?? modeAuthenticator();
  const makeMcpHandler = options.createMcpHandlerFn ?? createMcpHandler;
  const responseMode = options.responseMode ?? "auto";
  const app = new Hono<McpWorkerAppEnv>();

  app.use("*", createRequestHygieneMiddleware(options));

  registerOAuth(app, options);

  app.get("/health", (c) => {
    const identity = resolveMcpIdentity(c.env);
    return c.json(
      {
        status: "ok" as const,
        service: identity.service ?? "poros-mcp",
        version: identity.appVersion ?? POROS_VERSION,
        ...(identity.appVersion ? { appVersion: identity.appVersion } : {}),
        ...(identity.contractVersion
          ? { contractVersion: identity.contractVersion }
          : {}),
        ...(identity.gitSha ? { gitSha: identity.gitSha } : {}),
        ...(identity.buildId ? { buildId: identity.buildId } : {}),
        ...(identity.workerVersionId
          ? { workerVersionId: identity.workerVersionId }
          : {}),
      },
      200,
    );
  });

  // Stateless Streamable HTTP endpoint: only POST is permitted; GET/DELETE return 405.
  app.on(["GET", "DELETE"], "/mcp", async (c) => {
    const config = c.get("config");
    const deadlineMs = options.requestDeadlineMs ?? config.requestDeadlineMs;
    const lifecycle = createRequestLifecycle({
      signal: c.req.raw.signal,
      deadlineMs,
      now: () => (options.now?.() ?? new Date()).getTime(),
    });
    const resolveTransport = createPerRequestTransportResolver(c, options);

    try {
      const authResult = await runBoundedAuth(
        authenticator,
        c.req.raw,
        c,
        lifecycle,
        options,
        {
          env: c.env,
          resolveTransport,
          correlationId: c.get("requestId"),
          resolveGatewayCapabilities: false,
        },
      );
      if (!authResult.ok) {
        if (authResult.status === 401) {
          const limited = await enforceUnauthenticatedRateLimit(c, options);
          if (limited) return limited;
        }
        return jsonMcpError(c, {
          status: authResult.status,
          code: authResult.code,
          message: authResult.message,
          retryAfterMs: authResult.retryAfterMs,
          wwwAuthenticate: authResult.wwwAuthenticate,
          event: authResult.reasonEvent,
          gatewayRequestId: authResult.gatewayRequestId,
          transport: config.gatewayTransport,
          failureKind: authResult.failureKind,
          upstreamStatus: authResult.upstreamStatus,
          requiredScope: authResult.requiredScope,
          missingScope: authResult.missingScope,
          oauthCategory: authResult.oauthCategory,
          oauthReason: authResult.oauthReason,
          deps: options,
        });
      }
      c.set("caller", authResult.caller);
      return jsonMcpError(c, {
        status: 405,
        code: "METHOD_NOT_ALLOWED",
        message:
          "Stateless Streamable HTTP MCP endpoint accepts POST requests only.",
        allow: "POST",
        event: "mcp.method_not_allowed",
        gatewayRequestId: authResult.gatewayRequestId,
        transport: config.gatewayTransport,
        deps: options,
      });
    } finally {
      lifecycle.dispose();
    }
  });

  app.post("/mcp", async (c) => {
    const config = c.get("config");
    const deadlineMs = options.requestDeadlineMs ?? config.requestDeadlineMs;
    const lifecycle = createRequestLifecycle({
      signal: c.req.raw.signal,
      deadlineMs,
      now: () => (options.now?.() ?? new Date()).getTime(),
    });
    const resolveTransport = createPerRequestTransportResolver(c, options);

    try {
      // 1. Authenticate caller's Bearer credential via Gateway (zero upstream credits).
      const authResult = await runBoundedAuth(
        authenticator,
        c.req.raw,
        c,
        lifecycle,
        options,
        {
          env: c.env,
          resolveTransport,
          correlationId: c.get("requestId"),
        },
      );
      if (!authResult.ok) {
        if (authResult.status === 401) {
          const limited = await enforceUnauthenticatedRateLimit(c, options);
          if (limited) return limited;
        }
        return jsonMcpError(c, {
          status: authResult.status,
          code: authResult.code,
          message: authResult.message,
          retryAfterMs: authResult.retryAfterMs,
          wwwAuthenticate: authResult.wwwAuthenticate,
          event: authResult.reasonEvent,
          gatewayRequestId: authResult.gatewayRequestId,
          transport: config.gatewayTransport,
          failureKind: authResult.failureKind,
          upstreamStatus: authResult.upstreamStatus,
          requiredScope: authResult.requiredScope,
          missingScope: authResult.missingScope,
          oauthCategory: authResult.oauthCategory,
          oauthReason: authResult.oauthReason,
          deps: options,
        });
      }

      const caller = authResult.caller;
      const authGatewayRequestId = authResult.gatewayRequestId;
      c.set("caller", caller);

      if (lifecycle.signal.aborted) {
        return lifecycleAbortResponse(c, lifecycle, "auth", options);
      }

      // 2. Enforce per-principal edge burst limit.
      let principalLimited: Response | null;
      try {
        principalLimited = await raceWithSignal(
          enforcePrincipalRateLimit(c, caller.principalId, options),
          lifecycle.signal,
        );
      } catch {
        return lifecycleAbortResponse(c, lifecycle, "rate_limit", options);
      }
      if (principalLimited) return principalLimited;

      // 3. Enforce strict JSON media type before reading body.
      const contentType = c.req.header("content-type");
      const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
      if (mediaType !== "application/json") {
        return jsonMcpError(c, {
          status: 415,
          code: "UNSUPPORTED_MEDIA_TYPE",
          message: "Content-Type must be application/json.",
          event: "mcp.invalid_content_type",
          deps: options,
        });
      }

      // 4. Read bounded request body BEFORE parsing or constructing MCP server.
      const bodyResult = await readBoundedRequestBody(
        c.req.raw,
        config.maxRequestBodyBytes,
        lifecycle.signal,
      );
      if (!bodyResult.ok) {
        if (bodyResult.reason === "aborted") {
          return lifecycleAbortResponse(c, lifecycle, "request_body", options);
        }
        return jsonMcpError(c, {
          status: bodyResult.status,
          code:
            bodyResult.status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST",
          message:
            bodyResult.status === 413
              ? `MCP request body exceeds limit (${config.maxRequestBodyBytes} bytes).`
              : bodyResult.reason === "invalid-content-length"
                ? "Invalid Content-Length header."
                : "Unable to read MCP request body.",
          event: "mcp.body_rejected",
          deps: options,
        });
      }

      if (lifecycle.signal.aborted) {
        return lifecycleAbortResponse(c, lifecycle, "request_body", options);
      }

      if (caller.scopes && !caller.scopes.includes(OAUTH_SCOPE_SEARCH)) {
        let payload;
        try {
          payload = JSON.parse(new TextDecoder().decode(bodyResult.bytes));
        } catch {
          /* SDK handles malformed JSON. */
        }
        const messages = Array.isArray(payload) ? payload : [payload];
        if (
          messages.some(
            (m) =>
              m?.method === "tools/call" && m?.params?.name === "poros_search",
          )
        )
          return jsonMcpError(c, {
            status: 403,
            code: "AUTHORIZATION_FAILED",
            message: "Search permission required.",
            event: "mcp.oauth.insufficient_scope",
            requiredScope: searchInsufficientScopeChallenge,
            missingScope: OAUTH_SCOPE_SEARCH,
            wwwAuthenticate: challenge(
              c.env,
              searchInsufficientScopeChallenge,
              "insufficient_scope",
            ),
            deps: options,
          });
      }

      // 5. Resolve the exact same Gateway transport for AgentRuntime execution.
      let gatewayTransport: ResolvedGatewayTransport;
      try {
        gatewayTransport = resolveTransport();
      } catch (error) {
        return jsonMcpError(c, {
          status: 503,
          code: "GATEWAY_UNAVAILABLE",
          message: "Poros Gateway transport is unavailable.",
          event: "mcp.gateway.transport_unavailable",
          transport: config.gatewayTransport,
          failureKind:
            error instanceof GatewayTransportResolutionError
              ? error.failureKind
              : "transport_error",
          deps: options,
        });
      }

      // Build an isolated per-request AgentRuntime (gateway-only, caller-scoped token).
      // POST /mcp always runs full Gateway capability verification during auth.
      const callerCapabilities = caller.capabilities!;
      const llmCap = callerCapabilities.providers.find(
        (p) => p.id === "openai-compatible",
      );
      const principalAllowsLlm = Boolean(
        llmCap && llmCap.available && llmCap.operations.includes("expand"),
      );
      const gatewayProviderTimeouts =
        callerCapabilities.limits.providerMaxTimeoutMs ?? {};
      const effectiveProviderMaxTimeouts: Record<string, number> = {};
      for (const [id, gwMs] of Object.entries(gatewayProviderTimeouts)) {
        const hostOverride = options.hostBounds?.providerMaxTimeouts?.[id];
        const maxProviderCeiling =
          options.hostBounds?.maxProviderTimeoutMs ?? 25_000;
        effectiveProviderMaxTimeouts[id] = Math.min(
          gwMs,
          hostOverride ?? maxProviderCeiling,
          maxProviderCeiling,
        );
      }
      const gatewayClientTimeoutMs = Math.max(
        callerCapabilities.limits.maxTimeoutMs,
        ...Object.values(effectiveProviderMaxTimeouts),
      );

      const runtime = createAgentRuntime({
        executionConfig: {
          mode: "gateway",
          gateway: {
            baseUrl: gatewayTransport.baseUrl,
            token: caller.token,
            timeoutMs: gatewayClientTimeoutMs,
            maxResponseBytes: callerCapabilities.limits.maxResponseBodyBytes,
          },
        },
        availableExecutionModes: ["gateway"],
        hostBounds: {
          ...options.hostBounds,
          maxRequestBytes: config.maxRequestBodyBytes,
          maxResponseBytes: config.maxResponseBodyBytes,
          maxProviderPageSize: Math.min(
            options.hostBounds?.maxProviderPageSize ??
              callerCapabilities.limits.maxPageSize,
            callerCapabilities.limits.maxPageSize,
          ),
          maxTimeoutMs: Math.min(
            options.hostBounds?.maxTimeoutMs ??
              callerCapabilities.limits.maxTimeoutMs,
            callerCapabilities.limits.maxTimeoutMs,
          ),
          ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
            ? { providerMaxTimeouts: effectiveProviderMaxTimeouts }
            : {}),
          allowLlmExpansion:
            (options.hostBounds?.allowLlmExpansion ?? true) &&
            principalAllowsLlm,
        },
        allowInsecureLocalhost: gatewayTransport.allowInsecureLocalhost,
        gatewayDeps: {
          fetch: caller.delegatedFetch ?? gatewayTransport.fetch,
          correlationId: c.get("requestId"),
          ...(options.now ? { now: () => options.now!().getTime() } : {}),
        },
        authMetadata: resolveWorkerAuthMetadata(config.authMode, caller),
        version: POROS_VERSION,
      });

      // 6. Execute stateless Streamable HTTP MCP handler (supports 2026-07-28 & 2025-era clients).
      const mcpHandler = makeMcpHandler(
        () =>
          createPorosMcpServer({
            oauthEnabled: !!caller.scopes,
            runtime,
            getCallContext: () => ({
              gatewayToken: caller.token,
              gatewayCapabilities: callerCapabilities,
              signal: c.req.raw.signal,
              deadlineAtMs: lifecycle.deadlineAtMs,
            }),
          }),
        {
          legacy: "stateless",
          maxRequestBodySize: config.maxRequestBodyBytes,
          responseMode,
          keepAliveMs: 0,
        },
      );

      const forwardedHeaders = new Headers(c.req.raw.headers);
      // Strip Authorization before handing into MCP transport internals; auth is already bound in AgentCallContext.
      forwardedHeaders.delete("authorization");
      // Drop original Content-Length so Fetch calculates exact length from bounded bytes.
      forwardedHeaders.delete("content-length");
      const boundedRequest = new Request(c.req.url, {
        method: "POST",
        headers: forwardedHeaders,
        body: bodyResult.bytes,
        signal: lifecycle.signal,
      });

      let handlerClosed = false;
      const closeHandlerOnce = async () => {
        if (handlerClosed) return;
        handlerClosed = true;
        await mcpHandler.close().catch(() => {});
      };

      // Keep the MCP handler alive until the response body has been fully
      // consumed, cancelled, or failed so streaming SSE/modern exchanges are
      // never prematurely aborted before emitting their frames.
      let mcpResponse: Response;
      let consumed: Awaited<ReturnType<typeof consumeBoundedMcpResponse>>;
      try {
        try {
          mcpResponse = await raceWithSignal(
            mcpHandler.fetch(boundedRequest),
            lifecycle.signal,
          );
        } catch {
          if (lifecycle.signal.aborted) {
            return lifecycleAbortResponse(c, lifecycle, "handler", options);
          }
          return jsonMcpError(c, {
            status: 500,
            code: "INTERNAL_ERROR",
            message: "MCP handler failed to process request.",
            event: "mcp.handler.failed",
            deps: options,
          });
        }

        // 7. Incrementally consume & verify bounded response stream (byte ceiling + cross-chunk secret guard).
        consumed = await consumeBoundedMcpResponse(mcpResponse, {
          maxBytes: config.maxResponseBodyBytes,
          secrets: [
            caller.token,
            c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
          ],
          signal: lifecycle.signal,
        });
      } finally {
        await closeHandlerOnce();
      }

      if (!consumed.ok) {
        if (consumed.reason === "aborted") {
          return lifecycleAbortResponse(c, lifecycle, "response", options);
        }
        if (consumed.reason === "too-large") {
          return jsonMcpError(c, {
            status: 500,
            code: "RESPONSE_TOO_LARGE",
            message: "MCP response exceeded configured byte ceiling.",
            event: "mcp.response.oversized",
            deps: options,
          });
        }
        if (consumed.reason === "secret-detected") {
          return jsonMcpError(c, {
            status: 500,
            code: "INTERNAL_ERROR",
            message: "Response blocked by secret redaction safeguard.",
            event: "mcp.response.secret_blocked",
            deps: options,
          });
        }
        return jsonMcpError(c, {
          status: 500,
          code: "INTERNAL_ERROR",
          message: "Failed to read MCP response stream.",
          event: "mcp.response.stream_error",
          deps: options,
        });
      }

      const outHeaders = new Headers(mcpResponse.headers);
      // Never leave a stale Content-Length header on reconstructed responses.
      outHeaders.delete("content-length");
      outHeaders.set("X-Request-Id", c.get("requestId"));
      outHeaders.set("Cache-Control", "no-store");
      outHeaders.set("X-Content-Type-Options", "nosniff");

      const nowMs = (options.now?.() ?? new Date()).getTime();
      emitMcpLog(
        {
          event: "mcp.request.completed",
          requestId: c.get("requestId"),
          gatewayRequestId: authGatewayRequestId,
          transport: gatewayTransport.mode,
          method: c.req.method,
          route: "/mcp",
          principalId: caller.principalId,
          status: mcpResponse.status,
          durationMs: Math.max(0, nowMs - c.get("startedAtMs")),
        },
        options.logSink,
      );

      const responseBody =
        consumed.bytes === null || NULL_BODY_STATUSES.has(mcpResponse.status)
          ? null
          : consumed.bytes;

      return new Response(responseBody, {
        status: mcpResponse.status,
        headers: outHeaders,
      });
    } finally {
      lifecycle.dispose();
    }
  });

  app.notFound(async (c) => {
    if (!c.get("caller")) {
      const limited = await enforceUnauthenticatedRateLimit(
        c,
        options,
        "mcp.rate_limit.unknown_route",
      );
      if (limited) return limited;
    }
    return jsonMcpError(c, {
      status: 404,
      code: "NOT_FOUND",
      message: "Route not found.",
      event: "mcp.not_found",
      deps: options,
    });
  });

  app.onError((_error, c) =>
    jsonMcpError(c, {
      status: 500,
      code: "INTERNAL_ERROR",
      message: "Internal MCP Worker error.",
      event: "mcp.unhandled_error",
      deps: options,
    }),
  );

  return app;
}
