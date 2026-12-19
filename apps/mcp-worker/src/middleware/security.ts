import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { loadMcpWorkerConfig } from "../config.js";
import { readBoundedRequestBody } from "../stream.js";
import type {
  McpFailureKind,
  McpGatewayTransportMode,
  McpWorkerAppEnv,
  McpWorkerLogEntry,
  McpWorkerRouteLabel,
  McpWorkerRuntimeDeps,
  RateLimiterBinding,
} from "../types.js";

export const RATE_LIMIT_PERIOD_MS = 60_000;

const TRUSTED_IP_PATTERN = /^[0-9a-fA-F:.]{2,64}$/;
const UNKNOWN_CALLER_BUCKET = "unknown-caller";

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

/**
 * Map raw request paths to a bounded fixed route label so user-controlled
 * paths (which could contain leaked tokens on malformed routes) are never
 * written into structured logs.
 */
export function classifyRoute(path: string): McpWorkerRouteLabel {
  if (path === "/health") return "/health";
  if (path === "/mcp") return "/mcp";
  if (path === "/authorize") return "/authorize";
  if (path === "/oauth/register") return "/oauth/register";
  if (path === "/oauth/token") return "/oauth/token";
  if (path === "/.well-known/oauth-authorization-server")
    return "/.well-known/oauth-authorization-server";
  if (
    path === "/.well-known/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource/mcp"
  )
    return "/.well-known/oauth-protected-resource";
  return "unknown";
}

function buildSafeLogEntry(entry: McpWorkerLogEntry): McpWorkerLogEntry {
  return {
    event: entry.event,
    requestId: entry.requestId,
    ...(entry.gatewayRequestId !== undefined
      ? { gatewayRequestId: entry.gatewayRequestId }
      : {}),
    ...(entry.transport !== undefined ? { transport: entry.transport } : {}),
    ...(entry.failureKind !== undefined
      ? { failureKind: entry.failureKind }
      : {}),
    ...(entry.upstreamStatus !== undefined
      ? { upstreamStatus: entry.upstreamStatus }
      : {}),
    ...(entry.method !== undefined ? { method: entry.method } : {}),
    ...(entry.route !== undefined ? { route: entry.route } : {}),
    ...(entry.principalId !== undefined
      ? { principalId: entry.principalId }
      : {}),
    status: entry.status,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
    ...(entry.errorCode !== undefined ? { errorCode: entry.errorCode } : {}),
    ...(entry.requiredScope !== undefined
      ? { requiredScope: entry.requiredScope }
      : {}),
    ...(entry.missingScope !== undefined
      ? { missingScope: entry.missingScope }
      : {}),
    ...(entry.oauthGrantType !== undefined
      ? { oauthGrantType: entry.oauthGrantType }
      : {}),
    ...(entry.oauthCategory !== undefined
      ? { oauthCategory: entry.oauthCategory }
      : {}),
    ...(entry.oauthReason !== undefined
      ? { oauthReason: entry.oauthReason }
      : {}),
    ...(entry.refreshTokenIssued !== undefined
      ? { refreshTokenIssued: entry.refreshTokenIssued }
      : {}),
    ...(entry.accessTokenExpiresIn !== undefined
      ? { accessTokenExpiresIn: entry.accessTokenExpiresIn }
      : {}),
    ...(entry.offlineAccessGranted !== undefined
      ? { offlineAccessGranted: entry.offlineAccessGranted }
      : {}),
  };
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

export function jsonMcpError(
  c: Context<McpWorkerAppEnv>,
  params: {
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
  },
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
      ...(params.requiredScope !== undefined
        ? { requiredScope: params.requiredScope }
        : {}),
      ...(params.missingScope !== undefined
        ? { missingScope: params.missingScope }
        : {}),
      ...(params.oauthGrantType !== undefined
        ? { oauthGrantType: params.oauthGrantType }
        : {}),
      ...(params.oauthCategory !== undefined
        ? { oauthCategory: params.oauthCategory }
        : {}),
      ...(params.oauthReason !== undefined
        ? { oauthReason: params.oauthReason }
        : {}),
    },
    params.deps.logSink,
  );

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

  return new Response(
    JSON.stringify({
      requestId,
      error: {
        code: params.code,
        message: params.message,
      },
    }),
    { status: params.status, headers },
  );
}

export function extractTrustedCallerKey(request: Request): string {
  const cfConnectingIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfConnectingIp && TRUSTED_IP_PATTERN.test(cfConnectingIp)) {
    return `ip:${cfConnectingIp.toLowerCase()}`;
  }
  return UNKNOWN_CALLER_BUCKET;
}

export type EdgeRateLimitDecision =
  | { readonly outcome: "allowed" }
  | { readonly outcome: "rate-limited"; readonly retryAfterMs: number }
  | { readonly outcome: "binding-missing" }
  | { readonly outcome: "binding-unavailable" };

export async function checkEdgeRateLimit(
  limiter: RateLimiterBinding | undefined,
  key: string,
  periodMs: number = RATE_LIMIT_PERIOD_MS,
): Promise<EdgeRateLimitDecision> {
  if (!limiter || typeof limiter.limit !== "function") {
    return { outcome: "binding-missing" };
  }
  try {
    const result = await limiter.limit({ key });
    if (!result.success) {
      return { outcome: "rate-limited", retryAfterMs: periodMs };
    }
    return { outcome: "allowed" };
  } catch {
    return { outcome: "binding-unavailable" };
  }
}

export function renderRateLimitFailure(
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

export function createRequestHygieneMiddleware(deps: McpWorkerRuntimeDeps) {
  return createMiddleware<McpWorkerAppEnv>(async (c, next) => {
    const requestId = crypto.randomUUID();
    const startedAtMs = (deps.now?.() ?? new Date()).getTime();
    c.set("requestId", requestId);
    c.set("startedAtMs", startedAtMs);

    c.header("X-Request-Id", requestId);
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");

    // Reject credential-like URL query params on every route.
    const url = new URL(c.req.url);
    for (const key of url.searchParams.keys()) {
      if (CREDENTIAL_QUERY_KEYS.has(key.toLowerCase())) {
        return jsonMcpError(c, {
          status: 400,
          code: "INVALID_REQUEST",
          message:
            "Credentials must not be passed in URL query parameters. Use Authorization: Bearer.",
          event: "mcp.request.query_credential_rejected",
          deps,
        });
      }
    }

    // Load & validate server config (health can still run even if config is inspected).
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

    // Exempt lightweight public liveness probe from Origin and pre-auth counters.
    if (c.req.method === "GET" && c.req.path === "/health") {
      await next();
      return;
    }

    // MCP Streamable HTTP DNS-rebinding & CSRF defense: validate Origin header when present.
    const originHeader = c.req.header("origin");
    if (originHeader !== undefined) {
      const normalized = URL.canParse(originHeader)
        ? new URL(originHeader).origin.toLowerCase()
        : null;
      const sameOriginConsent =
        c.req.path === "/authorize" &&
        (c.env.MCP_AUTH_MODE ?? "bearer") !== "bearer" &&
        originHeader === c.env.MCP_OAUTH_ISSUER;
      if (
        !sameOriginConsent &&
        (!normalized || !config.allowedOrigins.has(normalized))
      ) {
        return jsonMcpError(c, {
          status: 403,
          code: "ORIGIN_NOT_ALLOWED",
          message: "Request Origin is not allowed.",
          event: "mcp.origin.rejected",
          deps,
        });
      }
    }

    // Coarse pre-auth rate limit before Bearer verification or body reads.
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
  });
}

export async function readBoundedBodyBytes(
  request: Request,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<
  { ok: true; bytes: Uint8Array } | { ok: false; status: 413 | 400 | 408 }
> {
  const result = await readBoundedRequestBody(request, maxBytes, signal);
  if (result.ok) return result;
  if (result.reason === "aborted") {
    return { ok: false, status: 408 };
  }
  return { ok: false, status: result.status };
}
