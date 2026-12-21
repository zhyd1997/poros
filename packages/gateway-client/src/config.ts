import { GATEWAY_LIMITS } from "@workspace/gateway-contracts";

export interface GatewayClientConfig {
  baseUrl: string;
  token: string;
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

function validateBaseUrl(
  rawUrl: unknown,
  allowInsecureLocalhost: boolean | undefined,
): string {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed || !URL.canParse(trimmed)) {
    throw new GatewayConfigError(
      "POROS_GATEWAY_URL must be a valid HTTPS URL.",
    );
  }
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new GatewayConfigError(
      "POROS_GATEWAY_URL must not contain credentials, query parameters, or fragments.",
    );
  }
  if (parsed.protocol === "http:") {
    const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (!allowInsecureLocalhost || !isLoopback) {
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
  return parsed.href.replace(/\/+$/, "");
}

function validateSafeIntRange(
  value: unknown,
  min: number,
  max: number,
  message: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new GatewayConfigError(message);
  }
  return value;
}

export function validateGatewayClientConfig(
  raw: GatewayClientConfig,
): ValidatedGatewayClientConfig {
  if (!raw || typeof raw !== "object") {
    throw new GatewayConfigError("Gateway configuration is required.");
  }
  const baseUrl = validateBaseUrl(raw.baseUrl, raw.allowInsecureLocalhost);
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  if (!token || !VALID_TOKEN_PATTERN.test(token)) {
    throw new GatewayConfigError("POROS_GATEWAY_TOKEN is missing or invalid.");
  }
  const timeoutMs = validateSafeIntRange(
    raw.timeoutMs ?? GATEWAY_LIMITS.maxTimeoutMs,
    100,
    120_000,
    "Gateway timeoutMs must be an integer between 100 and 120000.",
  );
  const maxResponseBytes = validateSafeIntRange(
    raw.maxResponseBytes ?? GATEWAY_LIMITS.maxResponseBodyBytes,
    4096,
    16 * 1024 * 1024,
    "Gateway maxResponseBytes is out of bounds.",
  );
  return { baseUrl, token, timeoutMs, maxResponseBytes };
}
