import {
  GatewayConfigError,
  validateGatewayClientConfig,
  type ValidatedGatewayClientConfig,
} from "@workspace/gateway-client";
import type { ExecutionMode } from "./schemas.js";

export type AgentRuntimeErrorCode =
  | "INVALID_INPUT"
  | "CONFIGURATION_ERROR"
  | "LIMIT_EXCEEDED"
  | "RESPONSE_TOO_LARGE"
  | "AUTHENTICATION_FAILED"
  | "AUTHORIZATION_FAILED"
  | "PROTOCOL_INCOMPATIBLE"
  | "RATE_LIMIT_EXCEEDED"
  | "QUOTA_EXCEEDED"
  | "GATEWAY_UNAVAILABLE"
  | "REQUEST_CANCELLED"
  | "REQUEST_TIMEOUT"
  | "EXECUTION_FAILED";

export class AgentRuntimeError extends Error {
  readonly code: AgentRuntimeErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly status?: number;
  readonly details?: Record<string, unknown>;

  constructor(params: {
    code: AgentRuntimeErrorCode;
    message: string;
    retryable?: boolean;
    retryAfterMs?: number;
    status?: number;
    details?: Record<string, unknown>;
  }) {
    super(params.message);
    this.name = "AgentRuntimeError";
    this.code = params.code;
    this.retryable = params.retryable ?? false;
    if (params.retryAfterMs !== undefined) {
      this.retryAfterMs = params.retryAfterMs;
    }
    if (params.status !== undefined) {
      this.status = params.status;
    }
    if (params.details !== undefined) {
      this.details = params.details;
    }
  }
}

export type ResolvedExecutionConfig =
  | { readonly mode: "direct" }
  | { readonly mode: "fixture" }
  | {
      readonly mode: "gateway";
      readonly gateway: ValidatedGatewayClientConfig;
    }
  | {
      readonly mode: "gateway";
      readonly gateway: null;
      readonly configError: string;
    };

export interface ResolveExecutionConfigOptions {
  readonly overrideMode?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly defaultMode: "direct" | "gateway";
  readonly allowDirectMode?: boolean;
  readonly allowFixtureMode?: boolean;
  /**
   * When true, missing Gateway credentials return a gateway-mode config with
   * `gateway: null` and `configError` instead of throwing immediately, allowing
   * stdio MCP servers to initialize and return sanitized actionable tool errors.
   */
  readonly deferMissingGatewayCredentials?: boolean;
}

export function resolveExecutionConfig(
  options: ResolveExecutionConfigOptions,
): ResolvedExecutionConfig {
  const env = options.env ?? {};
  const allowDirectMode = options.allowDirectMode ?? true;
  const allowFixtureMode = options.allowFixtureMode ?? false;

  const rawMode = (
    options.overrideMode ??
    env.POROS_EXECUTION_MODE ??
    options.defaultMode
  )
    .trim()
    .toLowerCase();

  const allowedModes: ExecutionMode[] = ["gateway"];
  if (allowDirectMode) allowedModes.push("direct");
  if (allowFixtureMode) allowedModes.push("fixture");

  if (!allowedModes.includes(rawMode as ExecutionMode)) {
    throw new AgentRuntimeError({
      code: "CONFIGURATION_ERROR",
      message: `Invalid POROS_EXECUTION_MODE. Use ${allowedModes.map((m) => `'${m}'`).join(", ")}.`,
    });
  }

  if (rawMode === "direct") {
    return { mode: "direct" };
  }

  if (rawMode === "fixture") {
    return { mode: "fixture" };
  }

  const baseUrl = env.POROS_GATEWAY_URL ?? "";
  const token = env.POROS_GATEWAY_TOKEN ?? "";
  const allowInsecureLocalhost =
    env.POROS_GATEWAY_ALLOW_INSECURE_LOCAL?.trim().toLowerCase() === "true";

  if (!baseUrl.trim()) {
    const message =
      "Gateway mode requires POROS_GATEWAY_URL (no fallback to direct mode).";
    if (options.deferMissingGatewayCredentials) {
      return { mode: "gateway", gateway: null, configError: message };
    }
    throw new AgentRuntimeError({ code: "CONFIGURATION_ERROR", message });
  }

  if (!token.trim()) {
    const message =
      "Gateway mode requires POROS_GATEWAY_TOKEN (no fallback to direct mode).";
    if (options.deferMissingGatewayCredentials) {
      return { mode: "gateway", gateway: null, configError: message };
    }
    throw new AgentRuntimeError({ code: "CONFIGURATION_ERROR", message });
  }

  try {
    const gateway = validateGatewayClientConfig({
      baseUrl,
      token,
      allowInsecureLocalhost,
    });
    return { mode: "gateway", gateway };
  } catch (error) {
    const message =
      error instanceof GatewayConfigError
        ? error.message
        : "Invalid Gateway configuration.";
    if (options.deferMissingGatewayCredentials) {
      return { mode: "gateway", gateway: null, configError: message };
    }
    throw new AgentRuntimeError({ code: "CONFIGURATION_ERROR", message });
  }
}
