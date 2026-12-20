import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  createRequestLifecycle,
  raceWithSignal,
} from "@workspace/agent-runtime";
import type { Context } from "hono";
import { createPorosMcpServer } from "poros-mcp";
import type { McpAuthResult, McpRequestAuthenticator } from "./auth.js";
import type { AuthenticatedMcpCaller } from "./types.js";
import { challenge } from "./oauth-authenticate.js";
import { resourceChallengeScope, searchScope } from "./oauth-scopes.js";
import {
  emitMcpLog,
  enforcePrincipalRateLimit,
  enforceUnauthenticatedRateLimit,
  jsonMcpError,
} from "./middleware/security.js";
import {
  createPerRequestTransportResolver,
  lifecycleAbortResponse,
  runBoundedAuth,
} from "./mcp-lifecycle.js";
import {
  consumeMcpHandlerResponse,
  reconstructMcpResponse,
} from "./mcp-response.js";
import { createGatewayAgentRuntime } from "./mcp-runtime.js";
import { readBoundedRequestBody } from "./stream.js";
import { GatewayTransportResolutionError } from "./transport.js";
import type { McpWorkerAppEnv } from "./types.js";
import type { CreateMcpWorkerAppOptions } from "./mcp-app-options.js";

export async function handleMcpPost(
  c: Context<McpWorkerAppEnv>,
  options: CreateMcpWorkerAppOptions,
  authenticator: McpRequestAuthenticator,
  makeMcpHandler: typeof createMcpHandler,
  responseMode: "auto" | "json" | "sse",
): Promise<Response> {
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
      },
    );
    if (!authResult.ok) {
      if (authResult.status === 401) {
        const limited = await enforceUnauthenticatedRateLimit(c, options);
        if (limited) return limited;
      }
      return authFailureResponse(c, options, authResult);
    }

    const caller = authResult.caller;
    const authGatewayRequestId = authResult.gatewayRequestId;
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

    const body = await readAndAuthorizeMcpBody(c, options, lifecycle, caller);
    if (body instanceof Response) return body;

    let gatewayTransport;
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

    const runtime = createGatewayAgentRuntime({
      caller,
      config,
      deps: options,
      gatewayTransport,
      correlationId: c.get("requestId"),
    });

    const mcpHandler = makeMcpHandler(
      () =>
        createPorosMcpServer({
          oauthEnabled: !!caller.scopes,
          runtime,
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
      body: body.bytes,
      signal: lifecycle.signal,
    });

    const executed = await consumeMcpHandlerResponse({
      c,
      lifecycle,
      deps: options,
      mcpHandler,
      boundedRequest,
      secrets: [
        caller.token,
        c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
      ],
    });
    if (!executed.ok) return executed.response;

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
        status: executed.mcpResponse.status,
        durationMs: Math.max(0, nowMs - c.get("startedAtMs")),
      },
      options.logSink,
    );

    return reconstructMcpResponse(
      executed.mcpResponse,
      executed.consumed.bytes,
      c.get("requestId"),
    );
  } finally {
    lifecycle.dispose();
  }
}

function authFailureResponse(
  c: Context<McpWorkerAppEnv>,
  options: CreateMcpWorkerAppOptions,
  authResult: Extract<McpAuthResult, { ok: false }>,
): Response {
  return jsonMcpError(c, {
    status: authResult.status,
    code: authResult.code,
    message: authResult.message,
    retryAfterMs: authResult.retryAfterMs,
    wwwAuthenticate: authResult.wwwAuthenticate,
    event: authResult.reasonEvent,
    gatewayRequestId: authResult.gatewayRequestId,
    transport: c.get("config").gatewayTransport,
    failureKind: authResult.failureKind,
    upstreamStatus: authResult.upstreamStatus,
    requiredScope: authResult.requiredScope,
    missingScope: authResult.missingScope,
    oauthCategory: authResult.oauthCategory,
    oauthReason: authResult.oauthReason,
    deps: options,
  });
}

async function readAndAuthorizeMcpBody(
  c: Context<McpWorkerAppEnv>,
  options: CreateMcpWorkerAppOptions,
  lifecycle: ReturnType<typeof createRequestLifecycle>,
  caller: AuthenticatedMcpCaller,
): Promise<{ readonly bytes: Uint8Array } | Response> {
  const config = c.get("config");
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

  if (caller.scopes && !caller.scopes.includes(searchScope)) {
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(bodyResult.bytes));
    } catch {
      /* SDK handles malformed JSON. */
    }
    const messages = Array.isArray(payload) ? payload : [payload];
    if (
      messages.some(
        (m) => m?.method === "tools/call" && m?.params?.name === "poros_search",
      )
    )
      return jsonMcpError(c, {
        status: 403,
        code: "AUTHORIZATION_FAILED",
        message: "Search permission required.",
        event: "mcp.oauth.insufficient_scope",
        requiredScope: resourceChallengeScope,
        missingScope: searchScope,
        wwwAuthenticate: challenge(
          c.env,
          resourceChallengeScope,
          "insufficient_scope",
        ),
        deps: options,
      });
  }

  return { bytes: bodyResult.bytes };
}
