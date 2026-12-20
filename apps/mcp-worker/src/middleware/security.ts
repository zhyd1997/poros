import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { loadMcpWorkerConfig } from "../config.js";
import type {
  McpFailureKind,
  McpGatewayTransportMode,
  McpWorkerAppEnv,
  McpWorkerLogEntry,
  McpWorkerRouteLabel,
  McpWorkerRuntimeDeps,
} from "../types.js";
import {
  checkEdgeRateLimit,
  extractTrustedCallerKey,
  type EdgeRateLimitDecision,
} from "./rate-limit.js";

export { checkEdgeRateLimit, extractTrustedCallerKey };

const CREDENTIAL_QUERY_KEYS = new Set([
  "token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "authorization",
  "access_token",
  "bearer",
  "password",
  "refresh_token",
  "client_secret",
  "credential",
  "code_verifier",
]);

const ROUTE_LABELS: Readonly<Record<string, McpWorkerRouteLabel>> = {
  "/health": "/health",
  "/mcp": "/mcp",
  "/authorize": "/authorize",
  "/oauth/register": "/oauth/register",
  "/oauth/token": "/oauth/token",
  "/.well-known/oauth-authorization-server":
    "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource":
    "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp":
    "/.well-known/oauth-protected-resource",
};

/**
 * Map raw request paths to a bounded fixed route label so user-controlled
 * paths (which could contain leaked tokens on malformed routes) are never
 * written into structured logs.
 */
export function classifyRoute(path: string): McpWorkerRouteLabel {
  return ROUTE_LABELS[path] ?? "unknown";
}

const SAFE_OPTIONAL_LOG_KEYS = [
  "gatewayRequestId",
  "transport",
  "failureKind",
  "upstreamStatus",
  "method",
  "route",
  "principalId",
  "errorCode",
  "requiredScope",
  "missingScope",
  "refreshTokenIssued",
  "accessTokenExpiresIn",
  "offlineAccessGranted",
  "oauthGrantType",
  "oauthCategory",
  "oauthReason",
] as const;

function buildSafeLogEntry(entry: McpWorkerLogEntry): McpWorkerLogEntry {
  const safe: Record<string, unknown> = {
    event: entry.event,
    requestId: entry.requestId,
    status: entry.status,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
  };
  for (const key of SAFE_OPTIONAL_LOG_KEYS) {
    const value = entry[key];
    if (value !== undefined) {
      safe[key] = value;
    }
  }
  return safe as unknown as McpWorkerLogEntry;
}

export function emitMcpLog(
  entry: McpWorkerLogEntry,
  sink?: (entry: McpWorkerLogEntry) => void,
) {
  const safe = buildSafeLogEntry(entry);
  if (sink) {
    sink(safe);
    return;
  }
  console.log(JSON.stringify(safe));
}

export interface JsonMcpErrorParams {
  readonly status:
    | 400
    | 401
    | 403
    | 404
    | 405
    | 408
    | 409
    | 413
    | 415
    | 429
    | 500
    | 503
    | 504;
  readonly code: string;
  readonly message: string;
  readonly event: string;
  readonly retryAfterMs?: number;
  readonly wwwAuthenticate?: string;
  readonly allow?: string;
  readonly gatewayRequestId?: string;
  readonly transport?: McpGatewayTransportMode;
  readonly failureKind?: McpFailureKind;
  readonly upstreamStatus?: number;
  readonly requiredScope?: string;
  readonly missingScope?: string;
  readonly oauthGrantType?:
    | "authorization_code"
    | "refresh_token"
    | "revocation";
  readonly oauthCategory?: string;
  readonly oauthReason?: string;
  readonly deps: McpWorkerRuntimeDeps;
}

function buildErrorHeaders(
  requestId: string,
  params: JsonMcpErrorParams,
): Headers {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Request-Id": requestId,
    "X-Content-Type-Options": "nosniff",
  });
  if (params.retryAfterMs !== undefined) {
    headers.set(
      "Retry-After",
      String(Math.max(1, Math.ceil(params.retryAfterMs / 1000))),
    );
  }
  if (params.wwwAuthenticate) {
    headers.set("WWW-Authenticate", params.wwwAuthenticate);
  }
  if (params.allow) {
    headers.set("Allow", params.allow);
  }
  return headers;
}

export function jsonMcpError(
  c: Context<McpWorkerAppEnv>,
  params: JsonMcpErrorParams,
): Response {
  const requestId = c.get("requestId") || crypto.randomUUID();
  const startedAtMs = c.get("startedAtMs") || Date.now();
  const nowMs = (params.deps.now?.() ?? new Date()).getTime();

  emitMcpLog(
    {
      event: params.event,
      requestId,
      gatewayRequestId: params.gatewayRequestId,
      transport: params.transport ?? c.get("config")?.gatewayTransport,
      failureKind: params.failureKind,
      upstreamStatus: params.upstreamStatus,
      method: c.req.method,
      route: classifyRoute(c.req.path),
      principalId: c.get("caller")?.principalId,
      status: params.status,
      durationMs: Math.max(0, nowMs - startedAtMs),
      errorCode: params.code,
      requiredScope: params.requiredScope,
      missingScope: params.missingScope,
      oauthGrantType: params.oauthGrantType,
      oauthCategory: params.oauthCategory,
      oauthReason: params.oauthReason,
    },
    params.deps.logSink,
  );

  return new Response(
    JSON.stringify({
      requestId,
      error: {
        code: params.code,
        message: params.message,
      },
    }),
    { status: params.status, headers: buildErrorHeaders(requestId, params) },
  );
}

function renderRateLimitFailure(
  c: Context<McpWorkerAppEnv>,
  decision: Exclude<EdgeRateLimitDecision, { outcome: "allowed" }>,
  options: {
    readonly message: string;
    readonly event: string;
    readonly deps: McpWorkerRuntimeDeps;
  },
): Response {
  if (decision.outcome === "rate-limited") {
    return jsonMcpError(c, {
      status: 429,
      code: "RATE_LIMIT_EXCEEDED",
      message: options.message,
      retryAfterMs: decision.retryAfterMs,
      event: options.event,
      deps: options.deps,
    });
  }
  if (decision.outcome === "binding-missing") {
    return jsonMcpError(c, {
      status: 500,
      code: "INTERNAL_ERROR",
      message: "MCP Worker rate-limit protection is not configured.",
      event: "mcp.rate_limit.misconfigured",
      deps: options.deps,
    });
  }
  return jsonMcpError(c, {
    status: 503,
    code: "SERVICE_UNAVAILABLE",
    message: "MCP Worker rate-limit protection is temporarily unavailable.",
    event: "mcp.rate_limit.unavailable",
    deps: options.deps,
  });
}

export async function enforceUnauthenticatedRateLimit(
  c: Context<McpWorkerAppEnv>,
  deps: McpWorkerRuntimeDeps,
  event = "mcp.rate_limit.unauthenticated",
): Promise<Response | null> {
  const callerKey = extractTrustedCallerKey(c.req.raw);
  const decision = await checkEdgeRateLimit(
    c.env.RL_MCP_UNAUTHENTICATED,
    `unauth:${callerKey}`,
  );
  if (decision.outcome === "allowed") return null;
  return renderRateLimitFailure(c, decision, {
    message: "Too many unauthenticated requests.",
    event,
    deps,
  });
}

export async function enforcePrincipalRateLimit(
  c: Context<McpWorkerAppEnv>,
  principalId: string,
  deps: McpWorkerRuntimeDeps,
): Promise<Response | null> {
  const decision = await checkEdgeRateLimit(
    c.env.RL_MCP_PRINCIPAL,
    `principal:${principalId}`,
  );
  if (decision.outcome === "allowed") return null;
  return renderRateLimitFailure(c, decision, {
    message: "Principal rate limit exceeded.",
    event: "mcp.rate_limit.principal",
    deps,
  });
}

function hasCredentialQueryParam(rawUrl: string): boolean {
  const url = new URL(rawUrl);
  for (const key of url.searchParams.keys()) {
    if (CREDENTIAL_QUERY_KEYS.has(key.toLowerCase())) return true;
  }
  return false;
}

function isOriginAllowed(
  c: Context<McpWorkerAppEnv>,
  originHeader: string,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const sameOriginConsent =
    c.req.path === "/authorize" &&
    (c.env.MCP_AUTH_MODE ?? "bearer") !== "bearer" &&
    originHeader === c.env.MCP_OAUTH_ISSUER;
  if (sameOriginConsent) return true;
  if (!URL.canParse(originHeader)) return false;
  return allowedOrigins.has(new URL(originHeader).origin.toLowerCase());
}

async function runHygieneChecks(
  c: Context<McpWorkerAppEnv>,
  deps: McpWorkerRuntimeDeps,
  next: () => Promise<void>,
): Promise<Response | void> {
  const requestId = crypto.randomUUID();
  const startedAtMs = (deps.now?.() ?? new Date()).getTime();
  c.set("requestId", requestId);
  c.set("startedAtMs", startedAtMs);
  c.header("X-Request-Id", requestId);
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");

  if (hasCredentialQueryParam(c.req.url)) {
    return jsonMcpError(c, {
      status: 400,
      code: "INVALID_REQUEST",
      message:
        "Credentials must not be passed in URL query parameters. Use Authorization: Bearer.",
      event: "mcp.request.query_credential_rejected",
      deps,
    });
  }

  let config;
  try {
    config = loadMcpWorkerConfig(c.env);
  } catch {
    return jsonMcpError(c, {
      status: 500,
      code: "INTERNAL_ERROR",
      message: "MCP Worker configuration is invalid.",
      event: "mcp.config.invalid",
      deps,
    });
  }
  c.set("config", config);

  if (c.req.method === "GET" && c.req.path === "/health") {
    await next();
    return;
  }

  const originHeader = c.req.header("origin");
  if (
    originHeader !== undefined &&
    !isOriginAllowed(c, originHeader, config.allowedOrigins)
  ) {
    return jsonMcpError(c, {
      status: 403,
      code: "ORIGIN_NOT_ALLOWED",
      message: "Request Origin is not allowed.",
      event: "mcp.origin.rejected",
      deps,
    });
  }

  const callerKey = extractTrustedCallerKey(c.req.raw);
  const preAuthDecision = await checkEdgeRateLimit(
    c.env.RL_MCP_PREAUTH,
    `preauth:${callerKey}`,
  );
  if (preAuthDecision.outcome !== "allowed") {
    return renderRateLimitFailure(c, preAuthDecision, {
      message: "Too many requests.",
      event: "mcp.rate_limit.preauth",
      deps,
    });
  }

  await next();
}

export function createRequestHygieneMiddleware(deps: McpWorkerRuntimeDeps) {
  return createMiddleware<McpWorkerAppEnv>((c, next) =>
    runHygieneChecks(c, deps, next),
  );
}
