import type { Context } from "hono";
import { issuer } from "./oauth-provider.js";
import { resourceScopes } from "./oauth-scopes.js";
import { checkEdgeRateLimit, emitMcpLog } from "./middleware/security.js";
import { readBoundedRequestBody } from "./stream.js";
import type {
  McpWorkerAppEnv,
  McpWorkerRouteLabel,
  McpWorkerRuntimeDeps,
} from "./types.js";
import { htmlErrorResponse } from "./oauth-ui.js";
import { prefersHtml } from "./ui/error.js";

export function rejectInvalidOAuthOrigin(
  c: Context<McpWorkerAppEnv>,
  url: URL,
  origin: string,
): Response | undefined {
  if (url.origin !== origin || url.href.length > 8192) {
    return c.json({ error: "invalid_request" }, 400);
  }
  return undefined;
}

export async function enforceOAuthRateLimit(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly deps: McpWorkerRuntimeDeps;
  readonly url: URL;
  readonly callerKey: string;
  readonly routeLabel: McpWorkerRouteLabel;
  readonly elapsedMs: () => number;
}): Promise<Response | undefined> {
  const { c, deps, url, callerKey, routeLabel, elapsedMs } = params;
  if (url.pathname !== "/authorize" && c.req.method !== "POST") {
    return undefined;
  }
  const rate = await checkEdgeRateLimit(
    c.env.RL_MCP_UNAUTHENTICATED,
    "oauth:" + url.pathname + ":" + callerKey,
  );
  if (rate.outcome === "allowed") return undefined;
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
      route: routeLabel,
      status,
      durationMs: elapsedMs(),
      errorCode: "temporarily_unavailable",
    },
    deps.logSink,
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

export async function boundOAuthRequest(
  c: Context<McpWorkerAppEnv>,
  req: Request,
): Promise<Request | Response> {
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

export function protectedResourceMetadata(
  c: Context<McpWorkerAppEnv>,
  req: Request,
  origin: string,
): Response | undefined {
  if (
    !new URL(req.url).pathname.startsWith(
      "/.well-known/oauth-protected-resource",
    )
  ) {
    return undefined;
  }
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

export function oauthIssuer(c: Context<McpWorkerAppEnv>): string {
  return issuer(c.env);
}
