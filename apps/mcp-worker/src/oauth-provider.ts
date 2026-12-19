import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import type { McpWorkerBindings } from "./types.js";

export const OAUTH_SCOPE_READ = "poros:read" as const;
export const OAUTH_SCOPE_SEARCH = "poros:search" as const;
export const OAUTH_SCOPE_OFFLINE_ACCESS = "offline_access" as const;

export type OAuthScope =
  | typeof OAUTH_SCOPE_READ
  | typeof OAUTH_SCOPE_SEARCH
  | typeof OAUTH_SCOPE_OFFLINE_ACCESS;

export type ResourceScope = typeof OAUTH_SCOPE_READ | typeof OAUTH_SCOPE_SEARCH;

/**
 * Authorization server supported scopes (RFC 8414 `scopes_supported`),
 * including the `offline_access` refresh-token grant scope.
 */
export const authorizationServerScopes = [
  OAUTH_SCOPE_READ,
  OAUTH_SCOPE_SEARCH,
  OAUTH_SCOPE_OFFLINE_ACCESS,
] as const;

/** All scopes the authorization server accepts, including offline refresh. */
export const scopes: string[] = [...authorizationServerScopes];

/**
 * Protected resource execution permissions advertised on RFC 9728
 * protected-resource metadata (`scopes_supported`). `offline_access` is
 * intentionally excluded: it governs refresh-token issuance, not resource
 * execution permissions.
 */
export const resourceScopes = [OAUTH_SCOPE_READ, OAUTH_SCOPE_SEARCH] as const;

/**
 * Initial HTTP 401 `WWW-Authenticate` challenge scopes on `/mcp` so MCP
 * clients following the MCP Scope Selection Strategy (WWW-Authenticate scope ->
 * PRM scopes_supported) can discover both resource permissions and
 * `offline_access` for refresh token persistence during initial connection.
 */
export const initialAuthChallengeScope = authorizationServerScopes.join(" ");

/**
 * HTTP 403 `insufficient_scope` challenge scopes: request only the resource
 * permissions required for the operation without forcing `offline_access`.
 */
export const readInsufficientScopeChallenge = OAUTH_SCOPE_READ;
export const searchInsufficientScopeChallenge = resourceScopes.join(" ");

/** Backward-compatible alias for resource execution challenge scopes. */
export const defaultResourceChallengeScope = searchInsufficientScopeChallenge;

/** Returns true when granted/token scopes authorize refresh-token issuance. */
export function hasOfflineAccessScope(
  grantedScopes: readonly string[],
): boolean {
  return grantedScopes.includes(OAUTH_SCOPE_OFFLINE_ACCESS);
}

export const metadataPath = "/.well-known/oauth-protected-resource/mcp";

export function issuer(env: McpWorkerBindings) {
  const value = env.MCP_OAUTH_ISSUER;
  if (
    !value ||
    !URL.canParse(value) ||
    new URL(value).origin !== value ||
    (!value.startsWith("https://") &&
      !(
        env.MCP_ENV === "local" &&
        new URL(value).protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname)
      ))
  )
    throw new Error("Invalid OAuth issuer");
  return value;
}

export function ttl(
  raw: string | undefined,
  fallback: number,
  maximum: number,
) {
  const seconds = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > maximum)
    throw new Error("Invalid OAuth TTL");
  return seconds;
}

export function dcrLimit(
  raw: string | undefined,
  fallback: number,
  maximum = 1000,
) {
  const limit = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum)
    throw new Error("Invalid OAuth DCR limit");
  return limit;
}

export async function digest(value: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function hasControlCharacter(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface OAuthErrorInfo {
  readonly code: string;
  readonly status: number;
  readonly internal?: {
    readonly category: string;
    readonly reason: string;
  };
}

export interface OAuthServerOptions {
  readonly callerKey?: string;
  readonly onOAuthError?: (info: OAuthErrorInfo) => void;
  /**
   * Optional hook invoked inside `tokenExchangeCallback` after client
   * authentication and grant ownership checks have passed. Throwing an
   * `OAuthError("invalid_grant", ...)` causes the provider to revoke the grant
   * and its tokens in KV before returning `400 invalid_grant`.
   */
  readonly beforeTokenExchange?: (options: {
    readonly grantType: string;
    readonly clientId: string;
    readonly userId: string;
    readonly grantId: string;
  }) => void | Promise<void>;
}

export function oauthServer(
  env: McpWorkerBindings,
  options: OAuthServerOptions = {},
) {
  const origin = issuer(env);
  return new OAuthAuthorizationServer<McpWorkerBindings>({
    issuer: origin,
    resources: [origin + "/mcp"],
    scopesSupported: scopes,
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: false,
    accessTokenTTL: ttl(env.MCP_OAUTH_ACCESS_TTL, 900, 3600),
    refreshTokenTTL: ttl(env.MCP_OAUTH_REFRESH_TTL, 2592000, 2592000),
    clientRegistrationTTL: 90 * 86400,
    clientRegistrationCallback: async ({ clientMetadata: m }) => {
      if (
        !Array.isArray(m.redirect_uris) ||
        !m.redirect_uris.length ||
        m.redirect_uris.length > 8 ||
        !m.redirect_uris.every(
          (uri: unknown) =>
            typeof uri === "string" &&
            uri.length <= 2048 &&
            !hasControlCharacter(uri) &&
            URL.canParse(uri) &&
            new URL(uri).protocol === "https:" &&
            !new URL(uri).username &&
            !new URL(uri).password &&
            !uri.includes("#"),
        ) ||
        (m.grant_types !== undefined &&
          (!Array.isArray(m.grant_types) ||
            !m.grant_types.every(
              (g) => g === "authorization_code" || g === "refresh_token",
            )))
      ) {
        return { description: "Unsupported registration metadata" };
      }
      const globalLimit = dcrLimit(env.MCP_OAUTH_DCR_DAILY_LIMIT, 100);
      const perCallerLimit = Math.min(
        globalLimit,
        dcrLimit(env.MCP_OAUTH_DCR_PER_CALLER_DAILY_LIMIT, 20),
      );
      if (
        !(await coordinator(env).admitRegistration(options.callerKey, {
          globalLimit,
          perCallerLimit,
        }))
      ) {
        return {
          code: "temporarily_unavailable",
          status: 429,
          description: "Client registration limit reached",
        };
      }
    },
    tokenExchangeCallback: async (callbackOptions) => {
      if (options.beforeTokenExchange) {
        await options.beforeTokenExchange({
          grantType: callbackOptions.grantType,
          clientId: callbackOptions.clientId,
          userId: callbackOptions.userId,
          grantId: callbackOptions.grantId,
        });
      }
      return hasOfflineAccessScope(callbackOptions.requestedScope)
        ? {}
        : { refreshTokenTTL: 0 };
    },
    onError: ({ code, status, headers, internal }) => {
      options.onOAuthError?.({ code, status, internal });
      return Response.json({ error: code }, { status, headers });
    },
  });
}

export function coordinator(env: McpWorkerBindings) {
  if (!env.OAUTH_STATE) throw new Error("Missing OAuth state");
  return env.OAUTH_STATE.getByName("oauth-v1");
}
