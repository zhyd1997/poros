import { issuer, ttl } from "./oauth-provider.js";
import { GATEWAY_LIMITS } from "@workspace/gateway-contracts";
import { SERVICE_BINDING_INTERNAL_ORIGIN } from "./transport.js";
import type {
  McpGatewayTransportMode,
  McpWorkerBindings,
  McpWorkerConfig,
} from "./types.js";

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

function parseGatewayTransport(
  raw: string | undefined,
): McpGatewayTransportMode {
  const normalized = raw?.trim().toLowerCase() ?? "";
  if (!normalized || normalized === "http") {
    return "http";
  }
  if (normalized === "service-binding") {
    return "service-binding";
  }
  throw new Error("MCP_GATEWAY_TRANSPORT must be 'http' or 'service-binding'.");
}

function validateGatewayUrl(
  rawGatewayUrl: string,
  allowInsecureLocalhost: boolean,
): string {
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
  return parsedUrl.href.replace(/\/+$/, "");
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

  const gatewayTransport = parseGatewayTransport(env.MCP_GATEWAY_TRANSPORT);

  const rawAuthMode = env.MCP_AUTH_MODE ?? "bearer";
  if (
    rawAuthMode !== "bearer" &&
    rawAuthMode !== "oauth" &&
    rawAuthMode !== "hybrid"
  )
    throw new Error("Invalid MCP_AUTH_MODE");
  const authMode = rawAuthMode;
  if (authMode !== "bearer") {
    issuer(env);
    ttl(env.MCP_OAUTH_ACCESS_TTL, 900, 3600);
    ttl(env.MCP_OAUTH_REFRESH_TTL, 2592000, 2592000);
    if (
      !env.OAUTH_KV ||
      !env.OAUTH_STATE ||
      (gatewayTransport === "service-binding" && !env.GATEWAY) ||
      !env.MCP_DELEGATION_PRIVATE_JWK ||
      !env.MCP_DELEGATION_KID ||
      !env.MCP_DELEGATION_AUDIENCE
    )
      throw new Error("Missing OAuth bindings");
    const key = JSON.parse(env.MCP_DELEGATION_PRIVATE_JWK);
    if (
      key.kty !== "EC" ||
      key.crv !== "P-256" ||
      ![key.x, key.y, key.d].every(
        (v) => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v),
      ) ||
      !/^[A-Za-z0-9_-]{1,48}$/.test(env.MCP_DELEGATION_KID) ||
      env.MCP_DELEGATION_AUDIENCE.length > 256
    )
      throw new Error("Invalid delegation settings");
    if (
      authMode === "hybrid" &&
      !/^[0-9a-f]{64}(,[0-9a-f]{64}){0,499}$/.test(
        env.MCP_LEGACY_TOKEN_DIGESTS ?? "",
      )
    )
      throw new Error("Invalid hybrid credential digests");
  }

  const allowInsecureLocalhost =
    gatewayTransport === "http" &&
    mode === "local" &&
    env.MCP_GATEWAY_ALLOW_INSECURE_LOCAL?.trim().toLowerCase() === "true";

  const rawGatewayUrl = env.MCP_GATEWAY_URL?.trim() ?? "";
  let gatewayBaseUrl: string;
  if (gatewayTransport === "service-binding") {
    // Validate optional MCP_GATEWAY_URL if supplied (e.g., kept for HTTP rollback)
    // so credentialed/malformed URLs fail fast, while always dispatching over
    // the internal Service Binding origin.
    if (rawGatewayUrl) {
      validateGatewayUrl(
        rawGatewayUrl,
        mode === "local" &&
          env.MCP_GATEWAY_ALLOW_INSECURE_LOCAL?.trim().toLowerCase() === "true",
      );
    }
    gatewayBaseUrl = SERVICE_BINDING_INTERNAL_ORIGIN;
  } else {
    gatewayBaseUrl = validateGatewayUrl(rawGatewayUrl, allowInsecureLocalhost);
  }

  return {
    env: mode,
    authMode,
    gatewayTransport,
    gatewayBaseUrl,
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
