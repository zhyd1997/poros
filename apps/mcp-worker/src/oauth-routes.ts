import type { Hono } from "hono";
import {
  classifyRoute,
  emitMcpLog,
  extractTrustedCallerKey,
} from "./middleware/security.js";
import { handleAuthorizeRequest } from "./oauth-authorize.js";
import { respondOAuthCatch } from "./oauth-errors.js";
import {
  boundOAuthRequest,
  enforceOAuthRateLimit,
  oauthIssuer,
  protectedResourceMetadata,
  rejectInvalidOAuthOrigin,
} from "./oauth-http.js";
import { metadataPath, oauthServer } from "./oauth-provider.js";
import { finalizeOAuthResponse, handleTokenRequest } from "./oauth-token.js";
import type { McpWorkerAppEnv, McpWorkerRuntimeDeps } from "./types.js";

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
    async (c) => {
      if ((c.env.MCP_AUTH_MODE ?? "bearer") === "bearer") return c.notFound();
      const url = new URL(c.req.url);
      const origin = oauthIssuer(c);
      const invalidOrigin = rejectInvalidOAuthOrigin(c, url, origin);
      if (invalidOrigin) return invalidOrigin;
      const callerKey = extractTrustedCallerKey(c.req.raw);
      const routeLabel = classifyRoute(url.pathname);
      const elapsedMs = () =>
        Math.max(
          0,
          (deps.now?.() ?? new Date()).getTime() - c.get("startedAtMs"),
        );
      const limited = await enforceOAuthRateLimit({
        c,
        deps,
        url,
        callerKey,
        routeLabel,
        elapsedMs,
      });
      if (limited) return limited;
      const server = oauthServer(c.env, {
        callerKey,
        onOAuthError: (info) => {
          emitMcpLog(
            {
              event: "mcp.oauth.error",
              requestId: c.get("requestId"),
              transport: c.get("config").gatewayTransport,
              method: c.req.method,
              route: routeLabel,
              status: info.status,
              durationMs: elapsedMs(),
              errorCode: info.code,
              ...(info.internal
                ? {
                    oauthCategory: info.internal.category,
                    oauthReason: info.internal.reason,
                  }
                : {}),
            },
            deps.logSink,
          );
        },
      });
      const api = server.getOAuthApi(c.env);
      const bounded = await boundOAuthRequest(c, c.req.raw);
      if (bounded instanceof Response) return bounded;
      const req = bounded;
      const metadata = protectedResourceMetadata(c, req, origin);
      if (metadata) return metadata;
      try {
        if (url.pathname === "/authorize") {
          return await handleAuthorizeRequest({
            c,
            deps,
            req,
            origin,
            api,
          });
        }
        if (url.pathname === "/oauth/token") {
          const token = await handleTokenRequest({
            c,
            deps,
            req,
            routeLabel,
            elapsedMs,
          });
          if (token.early) return token.response;
          return finalizeOAuthResponse(token.response, c.get("requestId"));
        }
        const result = await server.fetch(
          req,
          c.env,
          c.executionCtx as ExecutionContext,
        );
        return finalizeOAuthResponse(result, c.get("requestId"));
      } catch (error) {
        return await respondOAuthCatch({
          c,
          deps,
          error,
          req,
          url,
          routeLabel,
          elapsedMs,
        });
      }
    },
  );
}
