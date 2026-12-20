import type {
  GatewayExecuteRequest,
  GatewayOperation,
} from "@workspace/gateway-contracts";
import type { Context } from "hono";
import {
  CredentialResolutionError,
  createSecretsStoreCredentialResolver,
  type ProviderCredentials,
} from "../credentials/resolver.js";
import { jsonGatewayError } from "../http-error.js";
import { requiresUpstreamCredentials } from "../providers/registry.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export type ResolvedExecuteCredentials =
  | { readonly ok: false; readonly response: Response }
  | { readonly ok: true; readonly credentials: ProviderCredentials };

export async function resolveExecuteCredentials(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly providerId: string;
  readonly operation: GatewayOperation;
  readonly execRequest: GatewayExecuteRequest;
  readonly requestScope?: string;
}): Promise<ResolvedExecuteCredentials> {
  const needsCreds =
    params.execRequest.operation === "expand" ||
    requiresUpstreamCredentials(
      params.providerId,
      params.execRequest.input.options,
    );
  if (!needsCreds) {
    return { ok: true, credentials: { kind: "none", values: {} } };
  }
  const resolver =
    params.deps.credentialResolver ??
    createSecretsStoreCredentialResolver(
      params.c.env as unknown as Record<string, unknown>,
    );
  try {
    return { ok: true, credentials: await resolver.resolve(params.providerId) };
  } catch (error) {
    const message =
      error instanceof CredentialResolutionError &&
      error.code === "unsupported-auth"
        ? "Provider authentication mechanism is not supported in Gateway mode."
        : "Required provider credentials are unavailable.";
    return {
      ok: false,
      response: jsonGatewayError(params.c, {
        code: "PROVIDER_UNAVAILABLE",
        message,
        retryable: false,
        source: "gateway",
        scope: params.requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: params.providerId,
        operation: params.operation,
        event: "gateway.execute.credential_unavailable",
        logSink: params.deps.logSink,
        now: params.deps.now,
      }),
    };
  }
}
