export { OAuthState } from "./oauth-state.js";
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
  type McpAuthTransportContext,
  type McpRequestAuthenticator,
} from "./auth.js";
export { loadMcpWorkerConfig } from "./config.js";
export {
  GatewayTransportResolutionError,
  resolveGatewayTransport,
} from "./transport.js";
export type {
  AuthenticatedMcpCaller,
  GatewayServiceBinding,
  McpFailureKind,
  McpGatewayTransportMode,
  McpWorkerAppEnv,
  McpWorkerBindings,
  McpWorkerConfig,
  McpWorkerLogEntry,
  McpWorkerRuntimeDeps,
  RateLimiterBinding,
  ResolvedGatewayTransport,
} from "./types.js";
