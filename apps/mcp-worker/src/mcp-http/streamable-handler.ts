import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  createRequestLifecycle,
  raceWithSignal,
  type RequestLifecycle,
} from "@workspace/agent-runtime";
import type { Context } from "hono";
import { createPorosMcpServer } from "@workspace/mcp-server";
import type { McpRequestAuthenticator } from "../auth.js";
import {
  emitMcpLog,
  enforcePrincipalRateLimit,
  jsonMcpError,
} from "../middleware/security.js";
import {
  NULL_BODY_STATUSES,
  consumeBoundedMcpResponse,
  readBoundedRequestBody,
} from "../stream.js";
import {
  GatewayTransportResolutionError,
  resolveGatewayTransport,
} from "../transport.js";
import type {
  AuthenticatedMcpCaller,
  McpPrincipal,
  McpWorkerAppEnv,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "../types.js";
import {
  checkSearchScopeStepUp,
  lifecycleAbortResponse,
  mapStreamConsumptionFailure,
  renderAuthFailure,
  runBoundedAuth,
} from "./auth-guard.js";
import { emitSearchDiagnostics } from "../observability/search-diagnostics.js";
import { buildPerRequestAgentRuntime } from "./runtime-factory.js";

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

export async function handleUnsupportedMcpMethod(
  c: Context<McpWorkerAppEnv>,
  methodAuthenticator: McpRequestAuthenticator<McpPrincipal>,
  options: McpWorkerRuntimeDeps,
): Promise<Response> {
  const config = c.get("config");
  const lifecycle = createRequestLifecycle({
    signal: c.req.raw.signal,
    deadlineMs: options.requestDeadlineMs ?? config.requestDeadlineMs,
    now: () => (options.now?.() ?? new Date()).getTime(),
  });
  try {
    const authResult = await runBoundedAuth(
      methodAuthenticator,
      c,
      lifecycle,
      options,
      {
        env: c.env,
        resolveTransport: createPerRequestTransportResolver(c, options),
        correlationId: c.get("requestId"),
      },
    );
    if (!authResult.ok) return renderAuthFailure(c, authResult, options);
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
}

async function readAndValidatePostBody(
  c: Context<McpWorkerAppEnv>,
  lifecycle: RequestLifecycle,
  options: McpWorkerRuntimeDeps,
): Promise<Uint8Array | Response> {
  const config = c.get("config");
  const mediaType = c.req
    .header("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return jsonMcpError(c, {
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      message: "Content-Type must be application/json.",
      event: "mcp.invalid_content_type",
      deps: options,
    });
  }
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
      code: bodyResult.status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST",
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
  return bodyResult.bytes;
}

function finalizeMcpSuccessResponse(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly caller: AuthenticatedMcpCaller;
  readonly gatewayTransport: ResolvedGatewayTransport;
  readonly mcpResponse: Response;
  readonly bodyBytes: Uint8Array | null;
  readonly options: McpWorkerRuntimeDeps;
  readonly authGatewayRequestId?: string;
}): Response {
  const { c, caller, gatewayTransport, mcpResponse, options } = params;
  const outHeaders = new Headers(mcpResponse.headers);
  outHeaders.delete("content-length");
  outHeaders.set("X-Request-Id", c.get("requestId"));
  outHeaders.set("Cache-Control", "no-store");
  outHeaders.set("X-Content-Type-Options", "nosniff");
  const nowMs = (options.now?.() ?? new Date()).getTime();
  emitMcpLog(
    {
      event: "mcp.request.completed",
      requestId: c.get("requestId"),
      gatewayRequestId: params.authGatewayRequestId,
      transport: gatewayTransport.mode,
      method: c.req.method,
      route: "/mcp",
      principalId: caller.principalId,
      status: mcpResponse.status,
      durationMs: Math.max(0, nowMs - c.get("startedAtMs")),
    },
    options.logSink,
    c.env,
  );
  const body =
    params.bodyBytes === null || NULL_BODY_STATUSES.has(mcpResponse.status)
      ? null
      : params.bodyBytes;
  return new Response(body, {
    status: mcpResponse.status,
    headers: outHeaders,
  });
}

function buildForwardedPostRequest(
  c: Context<McpWorkerAppEnv>,
  bodyBytes: Uint8Array,
  signal: AbortSignal,
): Request {
  const headers = new Headers(c.req.raw.headers);
  headers.delete("authorization");
  headers.delete("content-length");
  return new Request(c.req.url, {
    method: "POST",
    headers,
    body: bodyBytes,
    signal,
  });
}

function createBoundedMcpHandler(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly caller: AuthenticatedMcpCaller;
  readonly gatewayTransport: ResolvedGatewayTransport;
  readonly lifecycle: RequestLifecycle;
  readonly makeMcpHandler: typeof createMcpHandler;
  readonly responseMode: "auto" | "json" | "sse";
  readonly options: McpWorkerRuntimeDeps;
  readonly authGatewayRequestId?: string;
}) {
  const { c, caller, gatewayTransport, lifecycle, options } = params;
  const config = c.get("config");
  const runtime = buildPerRequestAgentRuntime({
    caller,
    gatewayTransport,
    config,
    options,
    requestId: c.get("requestId"),
  });
  return params.makeMcpHandler(
    () =>
      createPorosMcpServer({
        oauthEnabled: !!caller.scopes,
        runtime,
        now: () => (options.now?.() ?? new Date()).getTime(),
        onSearchComplete: (event) => {
          emitSearchDiagnostics(event, {
            requestId: c.get("requestId"),
            gatewayRequestId: params.authGatewayRequestId,
            transport: gatewayTransport.mode,
            runtime: c.env,
            logSink: options.logSink,
            searchLogSink: options.searchLogSink,
          });
        },
        getCallContext: () => ({
          gatewayToken: caller.token,
          gatewayCapabilities: caller.capabilities,
          signal: c.req.raw.signal,
          deadlineAtMs: lifecycle.deadlineAtMs,
        }),
      }),
    {
      legacy: "stateless",
      maxRequestBodySize: config.maxRequestBodyBytes,
      responseMode: params.responseMode,
      keepAliveMs: 0,
    },
  );
}

async function invokeMcpHandler(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly caller: AuthenticatedMcpCaller;
  readonly gatewayTransport: ResolvedGatewayTransport;
  readonly bodyBytes: Uint8Array;
  readonly lifecycle: RequestLifecycle;
  readonly makeMcpHandler: typeof createMcpHandler;
  readonly responseMode: "auto" | "json" | "sse";
  readonly options: McpWorkerRuntimeDeps;
  readonly authGatewayRequestId?: string;
}): Promise<Response> {
  const { c, caller, lifecycle, options } = params;
  const config = c.get("config");
  const mcpHandler = createBoundedMcpHandler(params);
  const boundedRequest = buildForwardedPostRequest(
    c,
    params.bodyBytes,
    lifecycle.signal,
  );
  try {
    let mcpResponse: Response;
    try {
      mcpResponse = await raceWithSignal(
        mcpHandler.fetch(boundedRequest),
        lifecycle.signal,
      );
    } catch {
      return lifecycle.signal.aborted
        ? lifecycleAbortResponse(c, lifecycle, "handler", options)
        : jsonMcpError(c, {
            status: 500,
            code: "INTERNAL_ERROR",
            message: "MCP handler failed to process request.",
            event: "mcp.handler.failed",
            deps: options,
          });
    }
    const consumed = await consumeBoundedMcpResponse(mcpResponse, {
      maxBytes: config.maxResponseBodyBytes,
      secrets: [
        caller.token,
        c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
      ],
      signal: lifecycle.signal,
    });
    if (!consumed.ok) {
      return mapStreamConsumptionFailure(
        c,
        consumed.reason,
        lifecycle,
        options,
      );
    }
    return finalizeMcpSuccessResponse({
      ...params,
      mcpResponse,
      bodyBytes: consumed.bytes,
    });
  } finally {
    await mcpHandler.close().catch(() => {});
  }
}

export async function handleMcpPost(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly authenticator: McpRequestAuthenticator;
  readonly makeMcpHandler: typeof createMcpHandler;
  readonly responseMode: "auto" | "json" | "sse";
  readonly options: McpWorkerRuntimeDeps;
}): Promise<Response> {
  const { c, options } = params;
  const config = c.get("config");
  const lifecycle = createRequestLifecycle({
    signal: c.req.raw.signal,
    deadlineMs: options.requestDeadlineMs ?? config.requestDeadlineMs,
    now: () => (options.now?.() ?? new Date()).getTime(),
  });
  const resolveTransport = createPerRequestTransportResolver(c, options);
  try {
    const authResult = await runBoundedAuth(
      params.authenticator,
      c,
      lifecycle,
      options,
      { env: c.env, resolveTransport, correlationId: c.get("requestId") },
    );
    if (!authResult.ok) return renderAuthFailure(c, authResult, options);
    const caller = authResult.caller;
    c.set("caller", caller);
    if (lifecycle.signal.aborted) {
      return lifecycleAbortResponse(c, lifecycle, "auth", options);
    }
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
    const bodyOrError = await readAndValidatePostBody(c, lifecycle, options);
    if (bodyOrError instanceof Response) return bodyOrError;
    const scopeError = checkSearchScopeStepUp(c, caller, bodyOrError, options);
    if (scopeError) return scopeError;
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
    return await invokeMcpHandler({
      c,
      caller,
      gatewayTransport,
      bodyBytes: bodyOrError,
      lifecycle,
      makeMcpHandler: params.makeMcpHandler,
      responseMode: params.responseMode,
      options,
      authGatewayRequestId: authResult.gatewayRequestId,
    });
  } finally {
    lifecycle.dispose();
  }
}
