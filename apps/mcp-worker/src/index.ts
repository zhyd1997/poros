import { createMcpWorkerApp } from "./app.js";

const app = createMcpWorkerApp();

export default {
  fetch(
    request: Request,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
};

export { createMcpWorkerApp } from "./app.js";
export {
  createGatewayBearerAuthenticator,
  extractBearerToken,
  type McpAuthResult,
  type McpRequestAuthenticator,
} from "./auth.js";
export { loadMcpWorkerConfig } from "./config.js";
export type {
  AuthenticatedMcpCaller,
  McpWorkerAppEnv,
  McpWorkerBindings,
  McpWorkerConfig,
  McpWorkerLogEntry,
  McpWorkerRuntimeDeps,
  RateLimiterBinding,
} from "./types.js";
