import { modeAuthenticator, registerOAuth } from "./oauth.js";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { POROS_VERSION } from "@workspace/agent-runtime";
import { Hono } from "hono";
import { resolveMcpIdentity } from "./identity.js";
import {
  createRequestHygieneMiddleware,
  enforceUnauthenticatedRateLimit,
  jsonMcpError,
} from "./middleware/security.js";
import { handleMcpUnsupportedMethod } from "./mcp-method.js";
import { handleMcpPost } from "./mcp-post.js";
import type { CreateMcpWorkerAppOptions } from "./mcp-app-options.js";
import type { McpWorkerAppEnv } from "./types.js";

export type { CreateMcpWorkerAppOptions } from "./mcp-app-options.js";

export function createMcpWorkerApp(options: CreateMcpWorkerAppOptions = {}) {
  const authenticator = options.authenticator ?? modeAuthenticator();
  const methodAuthenticator =
    options.authenticator ?? modeAuthenticator("reject-method");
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
  app.on(["GET", "DELETE"], "/mcp", (c) =>
    handleMcpUnsupportedMethod(c, options, methodAuthenticator),
  );

  app.post("/mcp", (c) =>
    handleMcpPost(c, options, authenticator, makeMcpHandler, responseMode),
  );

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
