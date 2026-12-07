import { createMcpHandler } from "@modelcontextprotocol/server";
import { POROS_VERSION, createAgentRuntime } from "@workspace/agent-runtime";
import { containsAnySecret } from "@workspace/gateway-contracts";
import { Hono } from "hono";
import { createPorosMcpServer } from "poros-mcp";
import {
  createGatewayBearerAuthenticator,
  type McpRequestAuthenticator,
} from "./auth.js";
import {
  createRequestHygieneMiddleware,
  emitMcpLog,
  enforcePrincipalRateLimit,
  enforceUnauthenticatedRateLimit,
  jsonMcpError,
  readBoundedBodyBytes,
} from "./middleware/security.js";
import type { McpWorkerAppEnv, McpWorkerRuntimeDeps } from "./types.js";

export interface CreateMcpWorkerAppOptions extends McpWorkerRuntimeDeps {
  readonly authenticator?: McpRequestAuthenticator;
}

export function createMcpWorkerApp(options: CreateMcpWorkerAppOptions = {}) {
  const authenticator =
    options.authenticator ?? createGatewayBearerAuthenticator();
  const app = new Hono<McpWorkerAppEnv>();

  app.use("*", createRequestHygieneMiddleware(options));

  app.get("/health", (c) =>
    c.json(
      {
        status: "ok",
        service: "poros-mcp",
        version: POROS_VERSION,
      },
      200,
    ),
  );

  // Stateless Streamable HTTP endpoint: only POST is permitted; GET/DELETE return 405.
  app.on(["GET", "DELETE"], "/mcp", async (c) => {
    const authResult = await authenticator.authenticate(
      c.req.raw,
      c.get("config"),
      options,
    );
    if (!authResult.ok) {
      const limited = await enforceUnauthenticatedRateLimit(c, options);
      if (limited) return limited;
      return jsonMcpError(c, {
        status: authResult.status,
        code: authResult.code,
        message: authResult.message,
        retryAfterMs: authResult.retryAfterMs,
        wwwAuthenticate: authResult.wwwAuthenticate,
        event: authResult.reasonEvent,
        deps: options,
      });
    }
    return jsonMcpError(c, {
      status: 405,
      code: "METHOD_NOT_ALLOWED",
      message:
        "Stateless Streamable HTTP MCP endpoint accepts POST requests only.",
      allow: "POST",
      event: "mcp.method_not_allowed",
      deps: options,
    });
  });

  app.post("/mcp", async (c) => {
    const config = c.get("config");

    // 1. Authenticate caller's Bearer credential via Gateway (zero upstream credits).
    const authResult = await authenticator.authenticate(
      c.req.raw,
      config,
      options,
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
        deps: options,
      });
    }

    const caller = authResult.caller;
    c.set("caller", caller);

    // 2. Enforce per-principal edge burst limit.
    const principalLimited = await enforcePrincipalRateLimit(
      c,
      caller.principalId,
      options,
    );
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
    const bodyResult = await readBoundedBodyBytes(
      c.req.raw,
      config.maxRequestBodyBytes,
    );
    if (!bodyResult.ok) {
      return jsonMcpError(c, {
        status: bodyResult.status,
        code:
          bodyResult.status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST",
        message:
          bodyResult.status === 413
            ? `MCP request body exceeds limit (${config.maxRequestBodyBytes} bytes).`
            : "Invalid Content-Length header.",
        event: "mcp.body_rejected",
        deps: options,
      });
    }

    // 5. Build an isolated per-request AgentRuntime (gateway-only, caller-scoped token).
    const runtime = createAgentRuntime({
      executionConfig: {
        mode: "gateway",
        gateway: {
          baseUrl: config.gatewayBaseUrl,
          token: caller.token,
          timeoutMs: caller.capabilities.limits.maxTimeoutMs,
          maxResponseBytes: Math.min(
            config.maxResponseBodyBytes,
            caller.capabilities.limits.maxResponseBodyBytes,
          ),
        },
      },
      availableExecutionModes: ["gateway"],
      hostBounds: {
        ...options.hostBounds,
        maxRequestBytes: config.maxRequestBodyBytes,
        maxResponseBytes: config.maxResponseBodyBytes,
        maxProviderPageSize: Math.min(
          options.hostBounds?.maxProviderPageSize ??
            caller.capabilities.limits.maxPageSize,
          caller.capabilities.limits.maxPageSize,
        ),
        maxTimeoutMs: Math.min(
          options.hostBounds?.maxTimeoutMs ??
            caller.capabilities.limits.maxTimeoutMs,
          caller.capabilities.limits.maxTimeoutMs,
        ),
      },
      allowInsecureLocalhost: config.allowInsecureLocalhost,
      gatewayDeps: {
        ...(options.gatewayFetch ? { fetch: options.gatewayFetch } : {}),
        ...(options.now ? { now: () => options.now!().getTime() } : {}),
      },
      authMetadata: {
        required: true,
        scheme: "bearer-token",
        credentialSource: "http-authorization-header",
      },
      version: POROS_VERSION,
    });

    // 6. Execute stateless Streamable HTTP MCP handler (supports 2026-07-28 & 2025-era clients).
    const mcpHandler = createMcpHandler(
      () =>
        createPorosMcpServer({
          runtime,
          getCallContext: () => ({
            gatewayToken: caller.token,
            gatewayCapabilities: caller.capabilities,
            signal: c.req.raw.signal,
          }),
        }),
      {
        legacy: "stateless",
        maxRequestBodySize: config.maxRequestBodyBytes,
        responseMode: "auto",
        keepAliveMs: 0,
      },
    );

    const forwardedHeaders = new Headers(c.req.raw.headers);
    // Strip Authorization before handing into MCP transport internals; auth is already bound in AgentCallContext.
    forwardedHeaders.delete("authorization");
    const boundedRequest = new Request(c.req.url, {
      method: "POST",
      headers: forwardedHeaders,
      body: bodyResult.bytes,
      signal: c.req.raw.signal,
    });

    let mcpResponse: Response;
    try {
      mcpResponse = await mcpHandler.fetch(boundedRequest);
    } finally {
      await mcpHandler.close().catch(() => {});
    }

    // 7. Enforce response size ceiling and secret-leak guard on outgoing MCP payload.
    const responseText = await mcpResponse.text();
    const responseBytes = new TextEncoder().encode(responseText).byteLength;
    if (responseBytes > config.maxResponseBodyBytes) {
      return jsonMcpError(c, {
        status: 500,
        code: "RESPONSE_TOO_LARGE",
        message: "MCP response exceeded configured byte ceiling.",
        event: "mcp.response.oversized",
        deps: options,
      });
    }
    if (containsAnySecret(responseText, [caller.token])) {
      return jsonMcpError(c, {
        status: 500,
        code: "INTERNAL_ERROR",
        message: "Response blocked by secret redaction safeguard.",
        event: "mcp.response.secret_blocked",
        deps: options,
      });
    }

    const outHeaders = new Headers(mcpResponse.headers);
    outHeaders.set("X-Request-Id", c.get("requestId"));
    outHeaders.set("Cache-Control", "no-store");
    outHeaders.set("X-Content-Type-Options", "nosniff");

    const nowMs = (options.now?.() ?? new Date()).getTime();
    emitMcpLog(
      {
        event: "mcp.request.completed",
        requestId: c.get("requestId"),
        method: c.req.method,
        path: c.req.path,
        principalId: caller.principalId,
        status: mcpResponse.status,
        durationMs: Math.max(0, nowMs - c.get("startedAtMs")),
      },
      options.logSink,
    );

    return new Response(responseText, {
      status: mcpResponse.status,
      headers: outHeaders,
    });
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
