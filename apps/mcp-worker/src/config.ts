import { GATEWAY_LIMITS } from "@workspace/gateway-contracts";
import type { McpWorkerBindings, McpWorkerConfig } from "./types.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid numeric Worker setting: ${raw}`);
  }
  return parsed;
}

function parseAllowedOrigins(raw: string | undefined): Set<string> {
  const origins = new Set<string>();
  if (!raw?.trim()) return origins;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!URL.canParse(trimmed)) {
      throw new Error(`Invalid origin in MCP_ALLOWED_ORIGINS: ${trimmed}`);
    }
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("MCP_ALLOWED_ORIGINS entries must use HTTP or HTTPS.");
    }
    origins.add(parsed.origin.toLowerCase());
  }
  return origins;
}

export const DEFAULT_MCP_REQUEST_DEADLINE_MS = 30_000;

export function loadMcpWorkerConfig(env: McpWorkerBindings): McpWorkerConfig {
  const rawEnv = (env.MCP_ENV ?? "production").trim().toLowerCase();
  const mode: "local" | "production" =
    rawEnv === "local" ? "local" : "production";

  const allowInsecureLocalhost =
    mode === "local" &&
    env.MCP_GATEWAY_ALLOW_INSECURE_LOCAL?.trim().toLowerCase() === "true";

  const rawGatewayUrl = env.MCP_GATEWAY_URL?.trim() ?? "";
  if (!rawGatewayUrl || !URL.canParse(rawGatewayUrl)) {
    throw new Error("MCP_GATEWAY_URL must be configured with a valid URL.");
  }
  const parsedUrl = new URL(rawGatewayUrl);
  if (
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    throw new Error(
      "MCP_GATEWAY_URL must not contain credentials, query params, or fragments.",
    );
  }
  if (parsedUrl.protocol === "http:") {
    const isLoopback = LOOPBACK_HOSTS.has(parsedUrl.hostname.toLowerCase());
    if (!allowInsecureLocalhost || !isLoopback) {
      throw new Error(
        "MCP_GATEWAY_URL must use HTTPS (plain HTTP is allowed only for local loopback development).",
      );
    }
  } else if (parsedUrl.protocol !== "https:") {
    throw new Error("MCP_GATEWAY_URL must use HTTPS.");
  }

  return {
    env: mode,
    gatewayBaseUrl: parsedUrl.href.replace(/\/+$/, ""),
    allowInsecureLocalhost,
    allowedOrigins: parseAllowedOrigins(env.MCP_ALLOWED_ORIGINS),
    maxRequestBodyBytes: parsePositiveInt(
      env.MCP_MAX_REQUEST_BODY_BYTES,
      GATEWAY_LIMITS.maxRequestBodyBytes,
      1024,
      1024 * 1024,
    ),
    maxResponseBodyBytes: parsePositiveInt(
      env.MCP_MAX_RESPONSE_BODY_BYTES,
      GATEWAY_LIMITS.maxResponseBodyBytes,
      4096,
      8 * 1024 * 1024,
    ),
    requestDeadlineMs: parsePositiveInt(
      env.MCP_REQUEST_DEADLINE_MS,
      DEFAULT_MCP_REQUEST_DEADLINE_MS,
      100,
      60_000,
    ),
  };
}
