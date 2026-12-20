import {
  raceWithSignal,
  type RequestLifecycle,
} from "@workspace/agent-runtime";
import { GatewayClient } from "@workspace/gateway-client";
import {
  GATEWAY_CONTRACT_MIN_REQUIRED,
  GATEWAY_LIMITS,
  isGatewayContractCompatible,
} from "@workspace/gateway-contracts";
import {
  cancelledAuthResult,
  mapBearerAuthFailure,
  timeoutAuthResult,
} from "./auth-errors.js";
import {
  GatewayTransportResolutionError,
  resolveGatewayTransport,
} from "./transport.js";
import type {
  AuthenticatedMcpCaller,
  McpFailureKind,
  McpPrincipal,
  McpWorkerBindings,
  McpWorkerConfig,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "./types.js";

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

/**
 * Request-scoped authentication interface shared by Bearer and OAuth modes.
 */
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
  if (!VALID_BEARER_TOKEN.test(token)) {
    return { error: "malformed" };
  }
  return { token };
}

function resolveBearerTransport(
  config: McpWorkerConfig,
  deps: McpWorkerRuntimeDeps,
  transportContext: McpAuthTransportContext | undefined,
):
  | { readonly ok: true; readonly transport: ResolvedGatewayTransport }
  | {
      readonly ok: false;
      readonly result: Extract<McpAuthResult, { ok: false }>;
    } {
  try {
    return {
      ok: true,
      transport: transportContext?.resolveTransport
        ? transportContext.resolveTransport()
        : resolveGatewayTransport(transportContext?.env ?? {}, config, deps),
    };
  } catch (error) {
    return {
      ok: false,
      result: {
        ok: false,
        status: 503,
        code: "GATEWAY_UNAVAILABLE",
        message: "Unable to verify credentials with Poros Gateway.",
        reasonEvent: "mcp.auth.gateway_unavailable",
        failureKind:
          error instanceof GatewayTransportResolutionError
            ? error.failureKind
            : "transport_error",
      },
    };
  }
}

/**
 * Validates Authorization Bearer header syntax and
 * verifies the scoped credential against the Trusted Gateway's read-only
 * `GET /v1/capabilities` endpoint (zero upstream credits, zero cross-request
 * token caching, immediate expiry and revocation enforcement).
 */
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
        return cancelledAuthResult();
      }
      if (lifecycle?.isTimedOut()) {
        return timeoutAuthResult();
      }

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

      const resolved = resolveBearerTransport(config, deps, transportContext);
      if (!resolved.ok) return resolved.result;

      const remaining = lifecycle?.remainingMs();
      const timeoutMs =
        remaining !== undefined
          ? Math.max(
              100,
              Math.min(GATEWAY_LIMITS.maxTimeoutMs, Math.floor(remaining)),
            )
          : GATEWAY_LIMITS.maxTimeoutMs;

      let observedGatewayRequestId: string | undefined;
      const correlationId = transportContext?.correlationId;
      const client = new GatewayClient(
        {
          baseUrl: resolved.transport.baseUrl,
          token: extracted.token,
          allowInsecureLocalhost: resolved.transport.allowInsecureLocalhost,
          timeoutMs,
          maxResponseBytes: config.maxResponseBodyBytes,
        },
        {
          fetch: resolved.transport.fetch,
          onResponse: (meta) => {
            if (meta.requestId !== undefined) {
              observedGatewayRequestId = meta.requestId;
            }
          },
          ...(correlationId ? { correlationId } : {}),
          ...(deps.now ? { now: () => deps.now!().getTime() } : {}),
        },
      );

      const signal = lifecycle?.signal ?? request.signal;
      try {
        const capabilities = await raceWithSignal(
          client.capabilities(signal),
          signal,
        );
        const compatibility = isGatewayContractCompatible({
          clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
          serverContractVersion: capabilities.contractVersion,
        });
        if (!compatibility.compatible) {
          return {
            ok: false,
            status: 409,
            code: "PROTOCOL_INCOMPATIBLE",
            message:
              compatibility.reason ??
              "Poros MCP Worker is incompatible with the Gateway contract version.",
            reasonEvent: "mcp.auth.protocol_incompatible",
            failureKind: "protocol_incompatible",
            ...(observedGatewayRequestId !== undefined
              ? { gatewayRequestId: observedGatewayRequestId }
              : {}),
          };
        }
        return {
          ok: true,
          caller: {
            principalId: capabilities.principalId,
            token: extracted.token,
            capabilities,
          },
          ...(observedGatewayRequestId !== undefined
            ? { gatewayRequestId: observedGatewayRequestId }
            : {}),
        };
      } catch (error) {
        return mapBearerAuthFailure({
          error,
          request,
          lifecycle,
          signal,
          observedGatewayRequestId,
        });
      }
    },
  };
}
