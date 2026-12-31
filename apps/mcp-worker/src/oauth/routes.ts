import { AuthorizationError } from "@cloudflare/workers-oauth-provider";
import type { Context, Hono } from "hono";
import {
  checkEdgeRateLimit,
  classifyRoute,
  emitMcpLog,
  extractTrustedCallerKey,
} from "../middleware/security.js";
import {
  coordinator,
  issuer,
  metadataPath,
  oauthServer,
} from "../oauth-provider.js";
import { resourceScopes } from "../oauth-scopes.js";
import { readBoundedRequestBody } from "../stream.js";
import type {
  McpWorkerAppEnv,
  McpWorkerRouteLabel,
  McpWorkerRuntimeDeps,
} from "../types.js";
import { prefersHtml } from "../ui/error.js";
import { handleAuthorizeGet, handleAuthorizePost } from "./consent.js";
import {
  callbackNavigation,
  htmlErrorResponse,
  isFormUrlEncoded,
} from "./responses.js";

function elapsedMs(c: Context<McpWorkerAppEnv>, deps: McpWorkerRuntimeDeps) {
  return Math.max(
    0,
    (deps.now?.() ?? new Date()).getTime() - c.get("startedAtMs"),
  );
}

async function enforceOAuthRateLimit(
  c: Context<McpWorkerAppEnv>,
  url: URL,
  callerKey: string,
  deps: McpWorkerRuntimeDeps,
): Promise<Response | null> {
  if (url.pathname !== "/authorize" && c.req.method !== "POST") return null;
  const rate = await checkEdgeRateLimit(
    c.env.RL_MCP_UNAUTHENTICATED,
    "oauth:" + url.pathname + ":" + callerKey,
  );
  if (rate.outcome === "allowed") return null;
  const isRateLimited = rate.outcome === "rate-limited";
  const status = isRateLimited ? 429 : 503;
  const retryAfterSeconds = isRateLimited
    ? Math.max(1, Math.ceil(rate.retryAfterMs / 1000))
    : undefined;
  emitMcpLog(
    {
      event: isRateLimited
        ? "mcp.oauth.rate_limited"
        : "mcp.oauth.rate_limit_unavailable",
      requestId: c.get("requestId"),
      transport: c.get("config").gatewayTransport,
      method: c.req.method,
      route: classifyRoute(url.pathname),
      status,
      durationMs: elapsedMs(c, deps),
      errorCode: "temporarily_unavailable",
    },
    deps.logSink,
    c.env,
  );
  if (url.pathname === "/authorize" && prefersHtml(c.req.raw)) {
    return htmlErrorResponse(
      isRateLimited ? "rate_limited" : "temporarily_unavailable",
      status,
      c.get("requestId"),
      { retryAfterSeconds },
    );
  }
  const headers = new Headers({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-request-id": c.get("requestId"),
  });
  if (retryAfterSeconds !== undefined) {
    headers.set("retry-after", String(retryAfterSeconds));
  }
  return Response.json(
    { error: "temporarily_unavailable" },
    { status, headers },
  );
}

async function readBoundedOAuthRequest(
  c: Context<McpWorkerAppEnv>,
): Promise<Request | Response> {
  const req = c.req.raw;
  if (req.method !== "POST") return req;
  const bounded = await readBoundedRequestBody(
    req,
    16384,
    AbortSignal.any([
      req.signal,
      AbortSignal.timeout(c.get("config").requestDeadlineMs),
    ]),
  );
  if (!bounded.ok) {
    return c.json(
      { error: "invalid_request" },
      bounded.reason === "aborted" ? 408 : bounded.status,
    );
  }
  const forwardedHeaders = new Headers(req.headers);
  forwardedHeaders.delete("content-length");
  return new Request(req.url, {
    method: "POST",
    headers: forwardedHeaders,
    body: new Uint8Array(bounded.bytes),
  });
}

async function handleTokenEndpoint(
  c: Context<McpWorkerAppEnv>,
  req: Request,
  routeLabel: McpWorkerRouteLabel,
  deps: McpWorkerRuntimeDeps,
): Promise<Response> {
  if (
    req.method !== "POST" ||
    !isFormUrlEncoded(req.headers.get("content-type"))
  ) {
    emitMcpLog(
      {
        event: "mcp.oauth.error",
        requestId: c.get("requestId"),
        transport: c.get("config").gatewayTransport,
        method: c.req.method,
        route: routeLabel,
        status: 400,
        durationMs: elapsedMs(c, deps),
        errorCode: "invalid_request",
        oauthCategory: "token-endpoint-request",
        oauthReason:
          req.method !== "POST" ? "method_not_allowed" : "invalid_content_type",
      },
      deps.logSink,
      c.env,
    );
    return c.json({ error: "invalid_request" }, 400);
  }
  const exchanged = await coordinator(c.env).exchangeWithTelemetry(req);
  const t = exchanged.telemetry;
  emitMcpLog(
    {
      event: t.event,
      requestId: c.get("requestId"),
      transport: c.get("config").gatewayTransport,
      method: c.req.method,
      route: routeLabel,
      status: t.status,
      refreshTokenIssued: t.refreshTokenIssued,
      accessTokenExpiresIn: t.accessTokenExpiresIn,
      offlineAccessGranted: t.offlineAccessGranted,
      durationMs: elapsedMs(c, deps),
      ...(t.errorCode !== undefined ? { errorCode: t.errorCode } : {}),
      ...(t.grantType !== undefined ? { oauthGrantType: t.grantType } : {}),
      ...(t.oauthCategory !== undefined
        ? { oauthCategory: t.oauthCategory }
        : {}),
      ...(t.oauthReason !== undefined ? { oauthReason: t.oauthReason } : {}),
    },
    deps.logSink,
    c.env,
  );
  return exchanged.response;
}

async function handleOAuthCatchError(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly req: Request;
  readonly url: URL;
  readonly routeLabel: McpWorkerRouteLabel;
  readonly deps: McpWorkerRuntimeDeps;
  readonly error: unknown;
}): Promise<Response> {
  const { c, req, url, routeLabel, deps, error } = params;
  if (error instanceof AuthorizationError) {
    emitMcpLog(
      {
        event: "mcp.oauth.error",
        requestId: c.get("requestId"),
        transport: c.get("config").gatewayTransport,
        method: c.req.method,
        route: routeLabel,
        status: error.redirectTo ? 303 : 400,
        durationMs: elapsedMs(c, deps),
        errorCode: error.code,
        oauthCategory: "authorization-request",
      },
      deps.logSink,
      c.env,
    );
    if (req.method === "POST" && error.redirectTo && error.redirectUri) {
      return callbackNavigation(
        error.redirectTo,
        error.redirectUri,
        new Headers({ "cache-control": "no-store" }),
        c.get("requestId"),
      );
    }
    if (error.redirectTo) {
      return new Response(null, {
        status: 303,
        headers: {
          location: error.redirectTo,
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-request-id": c.get("requestId"),
        },
      });
    }
    if (url.pathname === "/authorize" && prefersHtml(req)) {
      return htmlErrorResponse("invalid_request", 400, c.get("requestId"));
    }
    return c.json({ error: "invalid_request" }, 400);
  }
  emitMcpLog(
    {
      event: "mcp.oauth.unavailable",
      requestId: c.get("requestId"),
      transport: c.get("config").gatewayTransport,
      method: c.req.method,
      route: routeLabel,
      status: 503,
      durationMs: elapsedMs(c, deps),
      errorCode: "temporarily_unavailable",
      failureKind: "oauth_storage_unavailable",
      oauthCategory: "oauth-infrastructure",
      oauthReason: "storage_or_state_error",
    },
    deps.logSink,
    c.env,
  );
  if (url.pathname === "/authorize" && prefersHtml(req)) {
    return htmlErrorResponse(
      "temporarily_unavailable",
      503,
      c.get("requestId"),
    );
  }
  return c.json({ error: "temporarily_unavailable" }, 503);
}

function finalizeOAuthHeaders(c: Context<McpWorkerAppEnv>, result: Response) {
  const headers = new Headers(result.headers);
  headers.delete("access-control-allow-origin");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-request-id", c.get("requestId"));
  return new Response(result.body, { status: result.status, headers });
}

async function handleOAuthRouteRequest(
  c: Context<McpWorkerAppEnv>,
  deps: McpWorkerRuntimeDeps,
): Promise<Response> {
  if ((c.env.MCP_AUTH_MODE ?? "bearer") === "bearer") return c.notFound();
  const url = new URL(c.req.url);
  const origin = issuer(c.env);
  if (url.origin !== origin || url.href.length > 8192) {
    return c.json({ error: "invalid_request" }, 400);
  }
  const callerKey = extractTrustedCallerKey(c.req.raw);
  const routeLabel = classifyRoute(url.pathname);
  const limited = await enforceOAuthRateLimit(c, url, callerKey, deps);
  if (limited) return limited;

  const server = oauthServer(c.env, {
    callerKey,
    onOAuthError: (info) =>
      emitMcpLog(
        {
          event: "mcp.oauth.error",
          requestId: c.get("requestId"),
          transport: c.get("config").gatewayTransport,
          method: c.req.method,
          route: routeLabel,
          status: info.status,
          durationMs: elapsedMs(c, deps),
          errorCode: info.code,
          ...(info.internal
            ? {
                oauthCategory: info.internal.category,
                oauthReason: info.internal.reason,
              }
            : {}),
        },
        deps.logSink,
        c.env,
      ),
  });
  const maybeReq = await readBoundedOAuthRequest(c);
  if (maybeReq instanceof Response) return maybeReq;
  const req = maybeReq;

  if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
    if (req.method !== "GET") {
      return c.json({ error: "invalid_request" }, 405, { Allow: "GET" });
    }
    return c.json({
      resource: origin + "/mcp",
      authorization_servers: [origin],
      scopes_supported: [...resourceScopes],
      bearer_methods_supported: ["header"],
    });
  }
  try {
    if (url.pathname === "/authorize") {
      const api = server.getOAuthApi(c.env);
      return req.method === "GET"
        ? await handleAuthorizeGet(c, req, api, origin)
        : await handleAuthorizePost({ c, req, api, origin, deps });
    }
    const result =
      url.pathname === "/oauth/token"
        ? await handleTokenEndpoint(c, req, routeLabel, deps)
        : await server.fetch(req, c.env, c.executionCtx as ExecutionContext);
    return finalizeOAuthHeaders(c, result);
  } catch (error) {
    return handleOAuthCatchError({ c, req, url, routeLabel, deps, error });
  }
}

export function registerOAuth(
  app: Hono<McpWorkerAppEnv>,
  deps: McpWorkerRuntimeDeps,
) {
  app.on(
    ["GET", "POST"],
    [
      metadataPath,
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
      "/oauth/register",
      "/oauth/token",
      "/authorize",
    ],
    (c) => handleOAuthRouteRequest(c, deps),
  );
}
