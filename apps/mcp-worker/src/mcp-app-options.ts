import { createMcpHandler } from "@modelcontextprotocol/server";
import type { McpRequestAuthenticator } from "./auth.js";
import type { McpWorkerRuntimeDeps } from "./types.js";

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
