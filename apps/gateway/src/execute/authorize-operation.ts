import type { GatewayOperation } from "@workspace/gateway-contracts";
import type { Context } from "hono";
import { authorizeProviderOperation } from "../auth/authorize.js";
import type { AuthenticatedPrincipal } from "../auth/principals.js";
import { jsonGatewayError } from "../http-error.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export function rejectUnauthorizedOperation(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly principal: AuthenticatedPrincipal;
  readonly providerId: string;
  readonly operation: GatewayOperation;
  readonly requestScope?: string;
}): Response | undefined {
  const authz = authorizeProviderOperation(
    params.principal,
    params.providerId,
    params.operation,
  );
  if (authz.allowed) return undefined;
  return jsonGatewayError(params.c, {
    code: "AUTHORIZATION_FAILED",
    message:
      authz.reason === "provider-not-allowed"
        ? "Caller is not authorized to access this provider."
        : "Caller is not authorized to perform this operation.",
    source: "gateway",
    scope: params.requestScope,
    usage: { upstreamDispatched: false, requests: 0 },
    provider: params.providerId,
    operation: params.operation,
    event: "gateway.execute.forbidden",
    logSink: params.deps.logSink,
    now: params.deps.now,
  });
}
