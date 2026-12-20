import type {
  GatewayErrorCode,
  GatewayErrorSource,
  GatewayErrorUsage,
} from "@workspace/gateway-contracts";
import { LlmUpstreamError } from "@workspace/llm";

export interface MappedGatewayFailure {
  readonly gatewayCode: GatewayErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly source: GatewayErrorSource;
  readonly usage: GatewayErrorUsage;
}

export function mapPrimaryProviderError(params: {
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
  upstreamRequests: number;
  retries: number;
  serverTimedOut: boolean;
  clientAborted: boolean;
}): MappedGatewayFailure {
  const upstreamDispatched = params.upstreamRequests > 0;
  const usage: GatewayErrorUsage = {
    upstreamDispatched,
    requests: params.upstreamRequests,
    retries: params.retries,
  };

  if (params.code === "cancelled") {
    if (params.serverTimedOut && !params.clientAborted) {
      return {
        gatewayCode: "PROVIDER_TIMEOUT",
        message: "Upstream provider request timed out.",
        retryable: true,
        source: "upstream",
        usage: {
          ...usage,
          ...(upstreamDispatched ? { uncertain: true } : {}),
        },
      };
    }
    return {
      gatewayCode: "REQUEST_CANCELLED",
      message: "Request was cancelled by caller.",
      retryable: false,
      source: "client",
      usage: {
        ...usage,
        ...(upstreamDispatched ? { uncertain: true } : {}),
      },
    };
  }

  switch (params.code) {
    case "unauthorized":
      return {
        gatewayCode: "PROVIDER_AUTH_FAILED",
        message: "Upstream provider authentication failed.",
        retryable: false,
        source: "upstream",
        usage,
      };
    case "timeout":
      return {
        gatewayCode: "PROVIDER_TIMEOUT",
        message: "Upstream provider request timed out.",
        retryable: true,
        ...(params.retryAfterMs !== undefined
          ? { retryAfterMs: params.retryAfterMs }
          : {}),
        source: "upstream",
        usage: {
          ...usage,
          ...(upstreamDispatched ? { uncertain: true } : {}),
        },
      };
    case "rate-limited":
      if (!params.retryable) {
        return {
          gatewayCode: "UPSTREAM_CREDIT_EXHAUSTED",
          message: "Upstream provider credit or billing limit reached.",
          retryable: false,
          ...(params.retryAfterMs !== undefined
            ? { retryAfterMs: params.retryAfterMs }
            : {}),
          source: "upstream",
          usage,
        };
      }
      return {
        gatewayCode: "UPSTREAM_RATE_LIMITED",
        message: "Upstream provider rate limit reached.",
        retryable: true,
        ...(params.retryAfterMs !== undefined
          ? { retryAfterMs: params.retryAfterMs }
          : {}),
        source: "upstream",
        usage,
      };
    case "invalid-request":
      if (upstreamDispatched) {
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
    case "unavailable":
      return {
        gatewayCode: "UPSTREAM_UNAVAILABLE",
        message: "Upstream provider is temporarily unavailable.",
        retryable: params.retryable,
        ...(params.retryAfterMs !== undefined
          ? { retryAfterMs: params.retryAfterMs }
          : {}),
        source: "upstream",
        usage,
      };
    case "invalid-response":
    default:
      return {
        gatewayCode: "UPSTREAM_INVALID_RESPONSE",
        message: "Upstream provider returned an invalid response.",
        retryable: false,
        source: "upstream",
        usage,
      };
  }
}

export function mapLlmError(
  error: unknown,
  serverTimedOut: boolean,
  clientAborted: boolean,
): MappedGatewayFailure {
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
    const usage: GatewayErrorUsage = {
      upstreamDispatched: error.upstreamDispatched,
      requests: error.upstreamDispatched ? 1 : 0,
      retries: 0,
    };
    switch (error.kind) {
      case "unauthorized":
        return {
          gatewayCode: "PROVIDER_AUTH_FAILED",
          message: "Upstream LLM authentication failed.",
          retryable: false,
          source: "upstream",
          usage,
        };
      case "credit-exhausted":
        return {
          gatewayCode: "UPSTREAM_CREDIT_EXHAUSTED",
          message: "Upstream LLM credit or billing limit reached.",
          retryable: false,
          retryAfterMs: error.retryAfterMs,
          source: "upstream",
          usage,
        };
      case "rate-limited":
        return {
          gatewayCode: "UPSTREAM_RATE_LIMITED",
          message: "Upstream LLM rate limit reached.",
          retryable: true,
          retryAfterMs: error.retryAfterMs,
          source: "upstream",
          usage,
        };
      case "timeout":
        return {
          gatewayCode: "PROVIDER_TIMEOUT",
          message: "Upstream LLM request timed out.",
          retryable: true,
          retryAfterMs: error.retryAfterMs,
          source: "upstream",
          usage: { ...usage, uncertain: error.upstreamDispatched },
        };
      case "invalid-request":
        return {
          gatewayCode: "UPSTREAM_INVALID_REQUEST",
          message: "Upstream LLM rejected request parameters.",
          retryable: false,
          source: "upstream",
          usage,
        };
      case "invalid-response":
        return {
          gatewayCode: "UPSTREAM_INVALID_RESPONSE",
          message: "Upstream LLM returned an invalid response.",
          retryable: false,
          source: "upstream",
          usage,
        };
      case "unavailable":
        return {
          gatewayCode: "UPSTREAM_UNAVAILABLE",
          message: "Upstream LLM is temporarily unavailable.",
          retryable: error.retryable,
          retryAfterMs: error.retryAfterMs,
          source: "upstream",
          usage,
        };
    }
  }
  return {
    gatewayCode: "UPSTREAM_FAILURE",
    message: "Upstream provider execution failed.",
    retryable: false,
    source: "upstream",
    usage: { upstreamDispatched: true, uncertain: true },
  };
}
