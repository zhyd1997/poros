import type { RequestLifecycle } from "@workspace/agent-runtime";
import {
  createGatewayBearerAuthenticator,
  extractBearerToken,
  type McpAuthResult,
  type McpRequestAuthenticator,
} from "./auth.js";
import { digest, issuer, metadataPath } from "./oauth-provider.js";
import {
  initialConnectionScope,
  readScope,
  resourceChallengeScope,
} from "./oauth-scopes.js";
import type { McpPrincipal, McpWorkerBindings } from "./types.js";
import { presentedResourceMatches } from "./oauth-redirect.js";
import { constantTimeDigestMatch } from "./oauth-ui.js";
import {
  assertDelegationGatewayCompatible,
  createDelegatedFetch,
  oauthUnauthorizedReason,
  verifyOAuthAccessToken,
  type VerifiedOAuthToken,
} from "./oauth-delegation.js";

export function challenge(
  env: McpWorkerBindings,
  scope: string,
  error?: string,
) {
  return (
    'Bearer resource_metadata="' +
    issuer(env) +
    metadataPath +
    '", scope="' +
    scope +
    '"' +
    (error ? ', error="' + error + '"' : "")
  );
}

export function modeAuthenticator(): McpRequestAuthenticator;
export function modeAuthenticator(
  purpose: "reject-method",
): McpRequestAuthenticator<McpPrincipal>;
export function modeAuthenticator(
  purpose?: "reject-method",
): McpRequestAuthenticator<McpPrincipal> {
  const bearer = createGatewayBearerAuthenticator();
  return {
    async authenticate(request, config, deps, lifecycle, context) {
      const env = context?.env ?? {};
      if ((env.MCP_AUTH_MODE ?? "bearer") === "bearer")
        return bearer.authenticate(request, config, deps, lifecycle, context);
      const header = request.headers.get("authorization");
      const extracted = extractBearerToken(header);
      if (
        "token" in extracted &&
        env.MCP_AUTH_MODE === "hybrid" &&
        constantTimeDigestMatch(
          await digest(extracted.token),
          env.MCP_LEGACY_TOKEN_DIGESTS!,
        )
      ) {
        return bearer.authenticate(request, config, deps, lifecycle, context);
      }
      return authenticateOAuthRequest({
        bearer,
        request,
        config,
        deps,
        lifecycle,
        context,
        env,
        header,
        extracted,
        purpose,
      });
    },
  };
}

async function authenticateOAuthRequest(params: {
  readonly bearer: McpRequestAuthenticator;
  readonly request: Request;
  readonly config: Parameters<McpRequestAuthenticator["authenticate"]>[1];
  readonly deps: Parameters<McpRequestAuthenticator["authenticate"]>[2];
  readonly lifecycle?: RequestLifecycle;
  readonly context?: Parameters<McpRequestAuthenticator["authenticate"]>[4];
  readonly env: McpWorkerBindings;
  readonly header: string | null;
  readonly extracted: ReturnType<typeof extractBearerToken>;
  readonly purpose?: "reject-method";
}): Promise<McpAuthResult<McpPrincipal>> {
  const { request, env, header, extracted, purpose } = params;
  const token = "token" in extracted ? extracted.token : undefined;
  const resource = issuer(env) + "/mcp";
  const resourceMatches = presentedResourceMatches(request.url, resource);
  const verification = await verifyOAuthAccessToken({
    env,
    request,
    token,
    resource,
    resourceMatches,
  });
  if (!verification.ok && verification.storageUnavailable) {
    return {
      ok: false,
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message: "OAuth verification storage is temporarily unavailable.",
      reasonEvent: "mcp.oauth.storage_unavailable",
      failureKind: "oauth_storage_unavailable",
      oauthCategory: "protected-resource",
      oauthReason: "oauth_storage_unavailable",
    };
  }
  const nowMs = () => (params.deps.now?.() ?? new Date()).getTime();
  const verified = verification.ok
    ? verification.verified
    : verification.verified;
  if (
    !verified ||
    verified.audience !== resource ||
    verified.expiresAt * 1000 <= nowMs()
  ) {
    return {
      ok: false,
      status: 401,
      code: "AUTHENTICATION_FAILED",
      message: "OAuth authorization required.",
      reasonEvent: "mcp.oauth.unauthorized",
      oauthCategory: "protected-resource",
      oauthReason: oauthUnauthorizedReason({
        token,
        extracted,
        resourceMatches,
        isActive: verification.ok ? true : verification.isActive,
        verified,
        resource,
        nowMs: nowMs(),
      }),
      wwwAuthenticate: challenge(
        env,
        header ? resourceChallengeScope : initialConnectionScope,
        header ? "invalid_token" : undefined,
      ),
    };
  }
  if (!verified.scope.includes(readScope))
    return {
      ok: false,
      status: 403,
      code: "AUTHORIZATION_FAILED",
      message: "Read permission required.",
      reasonEvent: "mcp.oauth.insufficient_scope",
      requiredScope: readScope,
      missingScope: readScope,
      wwwAuthenticate: challenge(env, readScope, "insufficient_scope"),
    };
  const principalId = (verified.props as { principalId: string }).principalId;
  // A 405 needs an authenticated principal for audit, but cannot execute
  // an operation. Only POST may obtain Gateway capabilities and delegation.
  if (purpose === "reject-method") return { ok: true, caller: { principalId } };
  return authenticateDelegatedGateway({
    ...params,
    verified,
    principalId,
    nowMs,
  });
}

async function authenticateDelegatedGateway(params: {
  readonly bearer: McpRequestAuthenticator;
  readonly request: Request;
  readonly config: Parameters<McpRequestAuthenticator["authenticate"]>[1];
  readonly deps: Parameters<McpRequestAuthenticator["authenticate"]>[2];
  readonly lifecycle?: RequestLifecycle;
  readonly context?: Parameters<McpRequestAuthenticator["authenticate"]>[4];
  readonly env: McpWorkerBindings;
  readonly verified: VerifiedOAuthToken;
  readonly principalId: string;
  readonly nowMs: () => number;
}): Promise<McpAuthResult> {
  const {
    bearer,
    request,
    config,
    deps,
    lifecycle,
    context,
    env,
    verified,
    principalId,
    nowMs,
  } = params;
  const marker = "poros-delegation-context";
  const gateway = await assertDelegationGatewayCompatible({
    env,
    config,
    deps,
    lifecycle,
    correlationId: context?.correlationId,
  });
  if (!gateway.ok)
    return {
      ok: false,
      status: 409,
      code: "PROTOCOL_INCOMPATIBLE",
      message: "Gateway delegation requires contract 1.2.0.",
      reasonEvent: "mcp.oauth.gateway_incompatible",
    };
  const delegatedFetch = createDelegatedFetch({
    env,
    verified,
    principalId,
    transportFetch: gateway.transport.fetch,
    lifecycle,
    nowMs,
  });
  const result = await bearer.authenticate(
    new Request(request.url, {
      headers: { authorization: "Bearer " + marker },
      signal: request.signal,
    }),
    config,
    deps,
    lifecycle,
    {
      ...context,
      resolveTransport: () => ({
        ...gateway.transport,
        fetch: delegatedFetch,
      }),
    },
  );
  if (!result.ok)
    return result.status === 401
      ? {
          ...result,
          reasonEvent: "mcp.oauth.delegation_rejected",
          oauthCategory: "gateway-delegation",
          oauthReason: "delegation_rejected",
          wwwAuthenticate: challenge(
            env,
            resourceChallengeScope,
            "invalid_token",
          ),
        }
      : result;
  if (result.caller.principalId !== principalId)
    throw new Error("Gateway principal mismatch");
  return {
    ...result,
    caller: { ...result.caller, delegatedFetch, scopes: verified.scope },
  };
}
