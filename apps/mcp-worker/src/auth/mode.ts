import {
  coordinator,
  digest,
  issuer,
  metadataPath,
  oauthServer,
} from "../oauth-provider.js";
import {
  initialConnectionScope,
  readScope,
  resourceChallengeScope,
} from "../oauth-scopes.js";
import type {
  McpPrincipal,
  McpWorkerBindings,
  McpWorkerRuntimeDeps,
} from "../types.js";
import {
  createGatewayBearerAuthenticator,
  extractBearerToken,
  type McpAuthResult,
  type McpRequestAuthenticator,
} from "./bearer.js";
import {
  createDelegatedFetch,
  verifyDelegationGatewayHealth,
} from "./delegation.js";
import { resolveGatewayTransport } from "../transport.js";

// Wrangler serves the public issuer on a proxy and rewrites request.url to the
// internal runtime address. Loopback issuers therefore match `/mcp` exactly.
export function presentedResourceMatches(requestUrl: string, resource: string) {
  const url = new URL(requestUrl);
  if (url.origin + url.pathname === resource) return true;
  if (url.pathname !== "/mcp") return false;
  const canonical = new URL(resource);
  return (
    canonical.protocol === "http:" &&
    (canonical.hostname === "127.0.0.1" ||
      canonical.hostname === "localhost" ||
      canonical.hostname === "[::1]")
  );
}

function constantTimeDigestMatch(
  candidate: string,
  allowedCsv: string,
): boolean {
  let matched = false;
  for (const raw of allowedCsv.split(",")) {
    const entry = raw.trim();
    if (entry.length !== candidate.length) continue;
    let diff = 0;
    for (let i = 0; i < candidate.length; i += 1) {
      diff |= candidate.charCodeAt(i) ^ entry.charCodeAt(i);
    }
    if (diff === 0) matched = true;
  }
  return matched;
}

export function challenge(
  env: McpWorkerBindings,
  scope: string,
  error?: string,
): string {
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

function classifyOAuthTokenFailure(params: {
  readonly extracted: ReturnType<typeof extractBearerToken>;
  readonly resourceMatches: boolean;
  readonly isActive: boolean;
  readonly hasVerified: boolean;
  readonly audienceMatches: boolean;
}): string {
  if ("error" in params.extracted) {
    return params.extracted.error === "malformed"
      ? "token_malformed"
      : "token_missing";
  }
  if (!params.resourceMatches) return "resource_mismatch";
  if (!params.isActive) return "token_inactive_or_revoked";
  if (!params.hasVerified) return "token_invalid_or_expired";
  if (!params.audienceMatches) return "audience_mismatch";
  return "token_expired";
}

type ValidatedToken = NonNullable<
  Awaited<ReturnType<ReturnType<typeof oauthServer>["validateToken"]>>
>;

async function validateOAuthBearer(params: {
  readonly env: McpWorkerBindings;
  readonly request: Request;
  readonly header: string | null;
  readonly extracted: ReturnType<typeof extractBearerToken>;
  readonly resource: string;
  readonly nowMs: () => number;
}): Promise<
  { ok: true; verified: ValidatedToken } | { ok: false; result: McpAuthResult }
> {
  const token =
    "token" in params.extracted ? params.extracted.token : undefined;
  const resourceMatches = presentedResourceMatches(
    params.request.url,
    params.resource,
  );
  let isActive = false;
  let verified: ValidatedToken | null = null;
  if (resourceMatches && token) {
    try {
      isActive = await coordinator(params.env).active(await digest(token));
      if (isActive) {
        verified = await oauthServer(params.env).validateToken<{
          principalId: string;
        }>(params.resource, token, params.env);
      }
    } catch {
      return {
        ok: false,
        result: {
          ok: false,
          status: 503,
          code: "SERVICE_UNAVAILABLE",
          message: "OAuth verification storage is temporarily unavailable.",
          reasonEvent: "mcp.oauth.storage_unavailable",
          failureKind: "oauth_storage_unavailable",
          oauthCategory: "protected-resource",
          oauthReason: "oauth_storage_unavailable",
        },
      };
    }
  }
  if (
    !verified ||
    verified.audience !== params.resource ||
    verified.expiresAt * 1000 <= params.nowMs()
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        status: 401,
        code: "AUTHENTICATION_FAILED",
        message: "OAuth authorization required.",
        reasonEvent: "mcp.oauth.unauthorized",
        oauthCategory: "protected-resource",
        oauthReason: classifyOAuthTokenFailure({
          extracted: params.extracted,
          resourceMatches,
          isActive,
          hasVerified: Boolean(verified),
          audienceMatches: verified?.audience === params.resource,
        }),
        wwwAuthenticate: challenge(
          params.env,
          params.header ? resourceChallengeScope : initialConnectionScope,
          params.header ? "invalid_token" : undefined,
        ),
      },
    };
  }
  return { ok: true, verified };
}

async function authenticateWithDelegation(params: {
  readonly bearer: McpRequestAuthenticator;
  readonly env: McpWorkerBindings;
  readonly request: Request;
  readonly config: Parameters<McpRequestAuthenticator["authenticate"]>[1];
  readonly deps: McpWorkerRuntimeDeps;
  readonly lifecycle: Parameters<McpRequestAuthenticator["authenticate"]>[3];
  readonly context: Parameters<McpRequestAuthenticator["authenticate"]>[4];
  readonly verified: ValidatedToken;
  readonly nowMs: () => number;
}): Promise<McpAuthResult> {
  const { env, config, deps, lifecycle, context, verified } = params;
  const principalId = (verified.props as { principalId: string }).principalId;
  const transport = resolveGatewayTransport(env, config, deps);
  const compatible = await verifyDelegationGatewayHealth({
    transport,
    config,
    deps,
    lifecycle,
    correlationId: context?.correlationId,
  });
  if (!compatible) {
    return {
      ok: false,
      status: 409,
      code: "PROTOCOL_INCOMPATIBLE",
      message: "Gateway delegation requires contract 1.2.0.",
      reasonEvent: "mcp.oauth.gateway_incompatible",
    };
  }
  const delegatedFetch = createDelegatedFetch({
    env,
    transport,
    principalId,
    scopes: verified.scope,
    tokenExpiresAtSec: verified.expiresAt,
    lifecycle,
    nowMs: params.nowMs,
  });
  const result = await params.bearer.authenticate(
    new Request(params.request.url, {
      headers: { authorization: "Bearer poros-delegation-context" },
      signal: params.request.signal,
    }),
    config,
    deps,
    lifecycle,
    {
      ...context,
      resolveTransport: () => ({ ...transport, fetch: delegatedFetch }),
    },
  );
  if (!result.ok) {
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
  }
  if (result.caller.principalId !== principalId) {
    throw new Error("Gateway principal mismatch");
  }
  return {
    ...result,
    caller: { ...result.caller, delegatedFetch, scopes: verified.scope },
  };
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
      if ((env.MCP_AUTH_MODE ?? "bearer") === "bearer") {
        return bearer.authenticate(request, config, deps, lifecycle, context);
      }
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
      const nowMs = () => (deps.now?.() ?? new Date()).getTime();
      const validation = await validateOAuthBearer({
        env,
        request,
        header,
        extracted,
        resource: issuer(env) + "/mcp",
        nowMs,
      });
      if (!validation.ok) return validation.result;
      if (!validation.verified.scope.includes(readScope)) {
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
      }
      if (purpose === "reject-method") {
        const principalId = (
          validation.verified.props as { principalId: string }
        ).principalId;
        return { ok: true, caller: { principalId } };
      }
      return authenticateWithDelegation({
        bearer,
        env,
        request,
        config,
        deps,
        lifecycle,
        context,
        verified: validation.verified,
        nowMs,
      });
    },
  };
}
