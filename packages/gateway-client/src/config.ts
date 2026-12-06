import { GATEWAY_LIMITS } from "@workspace/gateway-contracts";

export interface GatewayClientConfig {
  baseUrl: string;
  token: string;
  /**
   * Explicitly allow plain HTTP only for loopback development hosts
   * (`localhost`, `127.0.0.1`, `[::1]`). Never permits plain HTTP to remote hosts.
   */
  allowInsecureLocalhost?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface ValidatedGatewayClientConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
}

export class GatewayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayConfigError";
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const VALID_TOKEN_PATTERN = /^[!-~]{8,512}$/;

export function validateGatewayClientConfig(
  raw: GatewayClientConfig,
): ValidatedGatewayClientConfig {
  if (!raw || typeof raw !== "object") {
    throw new GatewayConfigError("Gateway configuration is required.");
  }

  const rawUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
  if (!rawUrl || !URL.canParse(rawUrl)) {
    throw new GatewayConfigError(
      "POROS_GATEWAY_URL must be a valid HTTPS URL.",
    );
  }
  const parsed = new URL(rawUrl);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new GatewayConfigError(
      "POROS_GATEWAY_URL must not contain credentials, query parameters, or fragments.",
    );
  }

  if (parsed.protocol === "http:") {
    const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (!raw.allowInsecureLocalhost || !isLoopback) {
      throw new GatewayConfigError(
        isLoopback
          ? "HTTP Gateway URLs require explicit local development opt-in (POROS_GATEWAY_ALLOW_INSECURE_LOCAL=true)."
          : "POROS_GATEWAY_URL must use HTTPS for non-local hosts.",
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new GatewayConfigError(
      "POROS_GATEWAY_URL must use the HTTPS protocol.",
    );
  }

  const rawToken = typeof raw.token === "string" ? raw.token.trim() : "";
  if (!rawToken || !VALID_TOKEN_PATTERN.test(rawToken)) {
    throw new GatewayConfigError("POROS_GATEWAY_TOKEN is missing or invalid.");
  }

  const timeoutMs = raw.timeoutMs ?? GATEWAY_LIMITS.maxTimeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > 120_000
  ) {
    throw new GatewayConfigError(
      "Gateway timeoutMs must be an integer between 100 and 120000.",
    );
  }

  const maxResponseBytes =
    raw.maxResponseBytes ?? GATEWAY_LIMITS.maxResponseBodyBytes;
  if (
    typeof maxResponseBytes !== "number" ||
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes < 4096 ||
    maxResponseBytes > 16 * 1024 * 1024
  ) {
    throw new GatewayConfigError("Gateway maxResponseBytes is out of bounds.");
  }

  const normalizedBaseUrl = parsed.href.replace(/\/+$/, "");

  return {
    baseUrl: normalizedBaseUrl,
    token: rawToken,
    timeoutMs,
    maxResponseBytes,
  };
}
