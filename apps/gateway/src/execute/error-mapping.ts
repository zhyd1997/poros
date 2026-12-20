import type {
  GatewayErrorCode,
  GatewayErrorSource,
  GatewayErrorUsage,
} from "@workspace/gateway-contracts";
import { LlmUpstreamError } from "@workspace/llm";

export interface MappedUpstreamError {
  readonly gatewayCode: GatewayErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly source: GatewayErrorSource;
  readonly usage: GatewayErrorUsage;
}

const PROVIDER_ERROR_TABLE: Record<
  string,
  Omit<MappedUpstreamError, "usage" | "retryAfterMs" | "retryable"> & {
    readonly retryable?: boolean;
  }
> = {
  unauthorized: {
    gatewayCode: "PROVIDER_AUTH_FAILED",
    message: "Upstream provider authentication failed.",
    retryable: false,
    source: "upstream",
  },
  timeout: {
    gatewayCode: "PROVIDER_TIMEOUT",
    message: "Upstream provider request timed out.",
    retryable: true,
    source: "upstream",
  },
  unavailable: {
    gatewayCode: "UPSTREAM_UNAVAILABLE",
    message: "Upstream provider is temporarily unavailable.",
    source: "upstream",
  },
};

function mapCancelledError(
  serverTimedOut: boolean,
  clientAborted: boolean,
  usage: GatewayErrorUsage,
): MappedUpstreamError {
  const isTimeout = serverTimedOut && !clientAborted;
  return {
    gatewayCode: isTimeout ? "PROVIDER_TIMEOUT" : "REQUEST_CANCELLED",
    message: isTimeout
      ? "Upstream provider request timed out."
      : "Request was cancelled by caller.",
    retryable: isTimeout,
    source: isTimeout ? "upstream" : "client",
    usage: usage.upstreamDispatched ? { ...usage, uncertain: true } : usage,
  };
}

function mapRateLimitedError(
  retryable: boolean,
  retryAfterMs: number | undefined,
  usage: GatewayErrorUsage,
): MappedUpstreamError {
  const retryPart = retryAfterMs !== undefined ? { retryAfterMs } : {};
  return {
    gatewayCode: retryable
      ? "UPSTREAM_RATE_LIMITED"
      : "UPSTREAM_CREDIT_EXHAUSTED",
    message: retryable
      ? "Upstream provider rate limit reached."
      : "Upstream provider credit or billing limit reached.",
    retryable,
    ...retryPart,
    source: "upstream",
    usage,
  };
}

function mapInvalidRequestError(usage: GatewayErrorUsage): MappedUpstreamError {
  if (usage.upstreamDispatched) {
    return {
      gatewayCode: "UPSTREAM_INVALID_REQUEST",
      message: "Upstream provider rejected request parameters.",
      retryable: false,
      source: "upstream",
      usage,
    };
  }
  return {
    gatewayCode: "INVALID_REQUEST",
    message: "Provider rejected request parameters.",
    retryable: false,
    source: "gateway",
    usage,
  };
}

export function mapPrimaryProviderError(params: {
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
  upstreamRequests: number;
  retries: number;
  serverTimedOut: boolean;
  clientAborted: boolean;
}): MappedUpstreamError {
  const usage: GatewayErrorUsage = {
    upstreamDispatched: params.upstreamRequests > 0,
    requests: params.upstreamRequests,
    retries: params.retries,
  };
  if (params.code === "cancelled") {
    return mapCancelledError(
      params.serverTimedOut,
      params.clientAborted,
      usage,
    );
  }
  if (params.code === "rate-limited") {
    return mapRateLimitedError(params.retryable, params.retryAfterMs, usage);
  }
  if (params.code === "invalid-request") {
    return mapInvalidRequestError(usage);
  }
  const entry = PROVIDER_ERROR_TABLE[params.code];
  if (!entry) {
    return {
      gatewayCode: "UPSTREAM_INVALID_RESPONSE",
      message: "Upstream provider returned an invalid response.",
      retryable: false,
      source: "upstream",
      usage,
    };
  }
  const retryPart =
    params.retryAfterMs !== undefined
      ? { retryAfterMs: params.retryAfterMs }
      : {};
  const finalUsage =
    params.code === "timeout" && usage.upstreamDispatched
      ? { ...usage, uncertain: true }
      : usage;
  return {
    ...entry,
    retryable: entry.retryable ?? params.retryable,
    ...retryPart,
    usage: finalUsage,
  };
}

const LLM_ERROR_TABLE: Record<
  string,
  Omit<MappedUpstreamError, "usage" | "retryAfterMs" | "retryable"> & {
    readonly retryable?: boolean;
  }
> = {
  unauthorized: {
    gatewayCode: "PROVIDER_AUTH_FAILED",
    message: "Upstream LLM authentication failed.",
    retryable: false,
    source: "upstream",
  },
  "credit-exhausted": {
    gatewayCode: "UPSTREAM_CREDIT_EXHAUSTED",
    message: "Upstream LLM credit or billing limit reached.",
    retryable: false,
    source: "upstream",
  },
  "rate-limited": {
    gatewayCode: "UPSTREAM_RATE_LIMITED",
    message: "Upstream LLM rate limit reached.",
    retryable: true,
    source: "upstream",
  },
  timeout: {
    gatewayCode: "PROVIDER_TIMEOUT",
    message: "Upstream LLM request timed out.",
    retryable: true,
    source: "upstream",
  },
  "invalid-request": {
    gatewayCode: "UPSTREAM_INVALID_REQUEST",
    message: "Upstream LLM rejected request parameters.",
    retryable: false,
    source: "upstream",
  },
  "invalid-response": {
    gatewayCode: "UPSTREAM_INVALID_RESPONSE",
    message: "Upstream LLM returned an invalid response.",
    retryable: false,
    source: "upstream",
  },
  unavailable: {
    gatewayCode: "UPSTREAM_UNAVAILABLE",
    message: "Upstream LLM is temporarily unavailable.",
    source: "upstream",
  },
};

export function mapLlmError(
  error: unknown,
  serverTimedOut: boolean,
  clientAborted: boolean,
): MappedUpstreamError {
  if (clientAborted && !serverTimedOut) {
    return {
      gatewayCode: "REQUEST_CANCELLED",
      message: "Request was cancelled by caller.",
      retryable: false,
      source: "client",
      usage: { upstreamDispatched: true, uncertain: true },
    };
  }
  if (serverTimedOut) {
    return {
      gatewayCode: "PROVIDER_TIMEOUT",
      message: "Upstream LLM request timed out.",
      retryable: true,
      source: "upstream",
      usage: { upstreamDispatched: true, uncertain: true },
    };
  }
  if (error instanceof LlmUpstreamError) {
    const entry = LLM_ERROR_TABLE[error.kind]!;
    const retryPart =
      error.retryAfterMs !== undefined
        ? { retryAfterMs: error.retryAfterMs }
        : {};
    const usage: GatewayErrorUsage = {
      upstreamDispatched: error.upstreamDispatched,
      requests: error.upstreamDispatched ? 1 : 0,
      retries: 0,
      ...(error.kind === "timeout"
        ? { uncertain: error.upstreamDispatched }
        : {}),
    };
    return {
      ...entry,
      retryable: entry.retryable ?? error.retryable,
      ...retryPart,
      usage,
    };
  }
  return {
    gatewayCode: "UPSTREAM_FAILURE",
    message: "Upstream provider execution failed.",
    retryable: false,
    source: "upstream",
    usage: { upstreamDispatched: true, uncertain: true },
  };
}
