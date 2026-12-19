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
