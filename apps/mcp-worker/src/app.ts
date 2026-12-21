import { createMcpHandler } from "@modelcontextprotocol/server";
import { POROS_VERSION } from "@workspace/agent-runtime";
import { Hono } from "hono";
import type { McpRequestAuthenticator } from "./auth.js";
import { resolveMcpIdentity } from "./identity.js";
import {
  handleMcpPost,
  handleUnsupportedMcpMethod,
} from "./mcp-http/streamable-handler.js";
import {
  createRequestHygieneMiddleware,
  enforceUnauthenticatedRateLimit,
  jsonMcpError,
} from "./middleware/security.js";
import { modeAuthenticator, registerOAuth } from "./oauth.js";
import type { McpWorkerAppEnv, McpWorkerRuntimeDeps } from "./types.js";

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

  app.on(["GET", "DELETE"], "/mcp", (c) =>
    handleUnsupportedMcpMethod(c, methodAuthenticator, options),
  );

  app.post("/mcp", (c) =>
    handleMcpPost({
      c,
      authenticator,
      makeMcpHandler,
      responseMode,
      options,
    }),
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
