import {
  isAbortError,
  isTimeoutError,
  raceWithSignal,
  type RequestLifecycle,
} from "@workspace/agent-runtime";
import { GatewayClient, GatewayClientError } from "@workspace/gateway-client";
import {
  GATEWAY_CONTRACT_MIN_REQUIRED,
  GATEWAY_LIMITS,
  isGatewayContractCompatible,
} from "@workspace/gateway-contracts";
import {
  GatewayTransportResolutionError,
  resolveGatewayTransport,
} from "../transport.js";
import type {
  AuthenticatedMcpCaller,
  McpFailureKind,
  McpPrincipal,
  McpWorkerBindings,
  McpWorkerConfig,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "../types.js";

const VALID_BEARER_TOKEN = /^[!-~]{8,512}$/;

export type McpAuthResult<
  Caller extends McpPrincipal = AuthenticatedMcpCaller,
> =
  | {
      readonly ok: true;
      readonly caller: Caller;
      readonly gatewayRequestId?: string;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 408 | 409 | 429 | 503 | 504;
      readonly code:
        | "AUTHENTICATION_FAILED"
        | "AUTHORIZATION_FAILED"
        | "PROTOCOL_INCOMPATIBLE"
        | "REQUEST_CANCELLED"
        | "REQUEST_TIMEOUT"
        | "RATE_LIMIT_EXCEEDED"
        | "QUOTA_EXCEEDED"
        | "GATEWAY_UNAVAILABLE"
        | "SERVICE_UNAVAILABLE";
      readonly message: string;
      readonly retryAfterMs?: number;
      readonly wwwAuthenticate?: string;
      readonly reasonEvent: string;
      readonly failureKind?: McpFailureKind;
      readonly upstreamStatus?: number;
      readonly gatewayRequestId?: string;
      /** Bounded OAuth scope and protocol diagnostics; never include token material. */
      readonly requiredScope?: string;
      readonly missingScope?: string;
      readonly oauthCategory?: string;
      readonly oauthReason?: string;
    };

export interface McpAuthTransportContext {
  readonly env?: McpWorkerBindings;
  readonly resolveTransport?: () => ResolvedGatewayTransport;
  readonly correlationId?: string;
}

export interface McpRequestAuthenticator<
  Caller extends McpPrincipal = AuthenticatedMcpCaller,
> {
  authenticate(
    request: Request,
    config: McpWorkerConfig,
    deps: McpWorkerRuntimeDeps,
    lifecycle?: RequestLifecycle,
    transportContext?: McpAuthTransportContext,
  ): Promise<McpAuthResult<Caller>>;
}

export function extractBearerToken(
  authHeader: string | null,
): { token: string } | { error: "missing" | "malformed" } {
  if (!authHeader) return { error: "missing" };
  if (authHeader.length > GATEWAY_LIMITS.maxAuthorizationHeaderBytes) {
    return { error: "malformed" };
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return { error: "malformed" };
  const token = match[1]!;
  return VALID_BEARER_TOKEN.test(token) ? { token } : { error: "malformed" };
}

function lifecycleFailure(
  kind: "cancelled" | "timeout",
  gatewayRequestId?: string,
): McpAuthResult {
  const extra = gatewayRequestId !== undefined ? { gatewayRequestId } : {};
  if (kind === "cancelled") {
    return {
      ok: false,
      status: 408,
      code: "REQUEST_CANCELLED",
      message: "Request was cancelled during authentication.",
      reasonEvent: "mcp.auth.cancelled",
      failureKind: "cancelled",
      ...extra,
    };
  }
  return {
    ok: false,
    status: 504,
    code: "REQUEST_TIMEOUT",
    message: "Request exceeded deadline during authentication.",
    reasonEvent: "mcp.auth.timeout",
    failureKind: "timeout",
    ...extra,
  };
}

type GatewayErrorPayload = Omit<
  Extract<McpAuthResult, { ok: false }>,
  "ok" | "gatewayRequestId" | "upstreamStatus"
>;
type GatewayErrorFn = (error: GatewayClientError) => GatewayErrorPayload;

const GATEWAY_ERROR_MAP: Record<string, GatewayErrorFn> = {
  AUTHENTICATION_FAILED: () => ({
    status: 401,
    code: "AUTHENTICATION_FAILED",
    message: "Invalid, expired, or revoked Gateway Bearer token.",
    wwwAuthenticate: 'Bearer realm="poros-mcp", error="invalid_token"',
    reasonEvent: "mcp.auth.rejected",
    failureKind: "auth_rejected",
  }),
  AUTHORIZATION_FAILED: () => ({
    status: 403,
    code: "AUTHORIZATION_FAILED",
    message: "Gateway principal is not authorized for this operation.",
    reasonEvent: "mcp.auth.forbidden",
    failureKind: "authorization_rejected",
  }),
  PROTOCOL_INCOMPATIBLE: (e) => ({
    status: 409,
    code: "PROTOCOL_INCOMPATIBLE",
    message:
      e.message ||
      "Poros MCP Worker is incompatible with the Gateway contract version.",
    reasonEvent: "mcp.auth.protocol_incompatible",
    failureKind: "protocol_incompatible",
  }),
  QUOTA_EXCEEDED: (e) => ({
    status: 429,
    code: "QUOTA_EXCEEDED",
    message: "Gateway daily quota exceeded.",
    retryAfterMs: e.retryAfterMs,
    reasonEvent: "mcp.auth.gateway_quota_exceeded",
    failureKind: "quota_exhausted",
  }),
  RATE_LIMIT_EXCEEDED: (e) => ({
    status: 429,
    code: "RATE_LIMIT_EXCEEDED",
    message: "Gateway rate limit exceeded.",
    retryAfterMs: e.retryAfterMs,
    reasonEvent: "mcp.auth.gateway_rate_limited",
    failureKind: "rate_limited",
  }),
};

function unavailableError(
  failureKind: McpFailureKind,
  gatewayRequestId?: string,
): McpAuthResult {
  return {
    ok: false,
    status: 503,
    code: "GATEWAY_UNAVAILABLE",
    message: "Unable to verify credentials with Poros Gateway.",
    reasonEvent: "mcp.auth.gateway_unavailable",
    failureKind,
    ...(gatewayRequestId !== undefined ? { gatewayRequestId } : {}),
  };
}

function mapGatewayAuthError(
  error: GatewayClientError,
  observedGatewayRequestId?: string,
): McpAuthResult {
  const gatewayRequestId = error.requestId ?? observedGatewayRequestId;
  const diag = {
    ...(gatewayRequestId !== undefined ? { gatewayRequestId } : {}),
    ...(error.upstreamStatus !== undefined
      ? { upstreamStatus: error.upstreamStatus }
      : {}),
  };
  if (error.failureKind !== "cloudflare_infra_error") {
    const mapper = GATEWAY_ERROR_MAP[error.code];
    if (mapper) return { ok: false, ...mapper(error), ...diag };
  }
  if (error.code === "PROVIDER_TIMEOUT") {
    return {
      ok: false,
      status: 504,
      code: "REQUEST_TIMEOUT",
      message: "Timed out verifying credentials with Poros Gateway.",
      reasonEvent: "mcp.auth.gateway_timeout",
      failureKind: error.failureKind ?? "timeout",
      ...diag,
    };
  }
  return {
    ...unavailableError(error.failureKind ?? "gateway_http_error"),
    ...diag,
  };
}

function mapAuthCatchError(params: {
  error: unknown;
  lifecycle?: RequestLifecycle;
  requestSignal: AbortSignal;
  signal: AbortSignal;
  observedGatewayRequestId?: string;
}): McpAuthResult {
  const { error, lifecycle, observedGatewayRequestId } = params;
  if (lifecycle?.isCallerCancelled() || params.requestSignal.aborted) {
    return lifecycleFailure("cancelled", observedGatewayRequestId);
  }
  if (lifecycle?.isTimedOut() || isTimeoutError(error, lifecycle)) {
    return lifecycleFailure("timeout", observedGatewayRequestId);
  }
  if (isAbortError(error, params.signal)) {
    return lifecycleFailure("cancelled", observedGatewayRequestId);
  }
  if (error instanceof GatewayClientError) {
    return mapGatewayAuthError(error, observedGatewayRequestId);
  }
  return unavailableError("transport_error", observedGatewayRequestId);
}

function resolveTransportOrError(
  transportContext: McpAuthTransportContext | undefined,
  config: McpWorkerConfig,
  deps: McpWorkerRuntimeDeps,
): ResolvedGatewayTransport | McpAuthResult {
  try {
    return transportContext?.resolveTransport
      ? transportContext.resolveTransport()
      : resolveGatewayTransport(transportContext?.env ?? {}, config, deps);
  } catch (error) {
    return unavailableError(
      error instanceof GatewayTransportResolutionError
        ? error.failureKind
        : "transport_error",
    );
  }
}

interface AuthClientParams {
  transport: ResolvedGatewayTransport;
  token: string;
  config: McpWorkerConfig;
  deps: McpWorkerRuntimeDeps;
  lifecycle?: RequestLifecycle;
  correlationId?: string;
}

function buildGatewayAuthClient(
  params: AuthClientParams,
  onRequestId: (id: string) => void,
) {
  const remaining = params.lifecycle?.remainingMs();
  const timeoutMs =
    remaining !== undefined
      ? Math.max(
          100,
          Math.min(GATEWAY_LIMITS.maxTimeoutMs, Math.floor(remaining)),
        )
      : GATEWAY_LIMITS.maxTimeoutMs;
  return new GatewayClient(
    {
      baseUrl: params.transport.baseUrl,
      token: params.token,
      allowInsecureLocalhost: params.transport.allowInsecureLocalhost,
      timeoutMs,
      maxResponseBytes: params.config.maxResponseBodyBytes,
    },
    {
      fetch: params.transport.fetch,
      onResponse: (meta) => {
        if (meta.requestId !== undefined) onRequestId(meta.requestId);
      },
      ...(params.correlationId ? { correlationId: params.correlationId } : {}),
      ...(params.deps.now ? { now: () => params.deps.now!().getTime() } : {}),
    },
  );
}

async function verifyGatewayCapabilities(
  params: AuthClientParams & { requestSignal: AbortSignal },
): Promise<McpAuthResult> {
  let observedGatewayRequestId: string | undefined;
  const client = buildGatewayAuthClient(params, (id) => {
    observedGatewayRequestId = id;
  });
  const signal = params.lifecycle?.signal ?? params.requestSignal;
  try {
    const capabilities = await raceWithSignal(
      client.capabilities(signal),
      signal,
    );
    const compat = isGatewayContractCompatible({
      clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
      serverContractVersion: capabilities.contractVersion,
    });
    const extraId =
      observedGatewayRequestId !== undefined
        ? { gatewayRequestId: observedGatewayRequestId }
        : {};
    if (!compat.compatible) {
      return {
        ok: false,
        status: 409,
        code: "PROTOCOL_INCOMPATIBLE",
        message:
          compat.reason ??
          "Poros MCP Worker is incompatible with the Gateway contract version.",
        reasonEvent: "mcp.auth.protocol_incompatible",
        failureKind: "protocol_incompatible",
        ...extraId,
      };
    }
    return {
      ok: true,
      caller: {
        principalId: capabilities.principalId,
        token: params.token,
        capabilities,
      },
      ...extraId,
    };
  } catch (error) {
    return mapAuthCatchError({
      error,
      lifecycle: params.lifecycle,
      requestSignal: params.requestSignal,
      signal,
      observedGatewayRequestId,
    });
  }
}

export function createGatewayBearerAuthenticator(): McpRequestAuthenticator {
  return {
    async authenticate(
      request,
      config,
      deps,
      lifecycle,
      transportContext,
    ): Promise<McpAuthResult> {
      if (lifecycle?.isCallerCancelled() || request.signal.aborted) {
        return lifecycleFailure("cancelled");
      }
      if (lifecycle?.isTimedOut()) return lifecycleFailure("timeout");

      const extracted = extractBearerToken(
        request.headers.get("authorization"),
      );
      if ("error" in extracted) {
        return {
          ok: false,
          status: 401,
          code: "AUTHENTICATION_FAILED",
          message: "Missing or malformed Authorization Bearer token.",
          wwwAuthenticate: 'Bearer realm="poros-mcp"',
          reasonEvent:
            extracted.error === "missing"
              ? "mcp.auth.missing"
              : "mcp.auth.malformed",
          failureKind: "auth_rejected",
        };
      }
      const transport = resolveTransportOrError(transportContext, config, deps);
      if ("ok" in transport) return transport;
      return verifyGatewayCapabilities({
        transport,
        token: extracted.token,
        config,
        deps,
        lifecycle,
        requestSignal: request.signal,
        correlationId: transportContext?.correlationId,
      });
    },
  };
}
