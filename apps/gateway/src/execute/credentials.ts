import type { Context } from "hono";
import {
  CredentialResolutionError,
  createSecretsStoreCredentialResolver,
  type ProviderCredentials,
} from "../credentials/resolver.js";
import { jsonGatewayError } from "../http-error.js";
import { requiresUpstreamCredentials } from "../providers/registry.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";
import type { ParsedExecuteContext } from "./parse-request.js";

export type ResolveCredentialsResult =
  | { readonly ok: true; readonly credentials: ProviderCredentials }
  | { readonly ok: false; readonly response: Response };

export async function resolveExecutionCredentials(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
  ctx: ParsedExecuteContext,
): Promise<ResolveCredentialsResult> {
  const { execRequest, providerId, operation, requestScope } = ctx;
  const needsCreds =
    execRequest.operation === "expand" ||
    requiresUpstreamCredentials(providerId, execRequest.input.options);
  if (!needsCreds) {
    return { ok: true, credentials: { kind: "none", values: {} } };
  }
  const resolver =
    deps.credentialResolver ??
    createSecretsStoreCredentialResolver(
      c.env as unknown as Record<string, unknown>,
    );
  try {
    return { ok: true, credentials: await resolver.resolve(providerId) };
  } catch (error) {
    const message =
      error instanceof CredentialResolutionError &&
      error.code === "unsupported-auth"
        ? "Provider authentication mechanism is not supported in Gateway mode."
        : "Required provider credentials are unavailable.";
    return {
      ok: false,
      response: jsonGatewayError(c, {
        code: "PROVIDER_UNAVAILABLE",
        message,
        retryable: false,
        source: "gateway",
        scope: requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        operation,
        event: "gateway.execute.credential_unavailable",
        logSink: deps.logSink,
        now: deps.now,
      }),
    };
  }
}
