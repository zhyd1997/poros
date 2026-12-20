import { offlineScope } from "./oauth-scopes.js";
import type { OAuthTokenDiagnostics } from "./types.js";

export type OAuthTokenGrantType =
  | "authorization_code"
  | "refresh_token"
  | "revocation";

export interface OAuthTokenExchangeTelemetry extends OAuthTokenDiagnostics {
  readonly event:
    | "mcp.oauth.token.issued"
    | "mcp.oauth.token.refreshed"
    | "mcp.oauth.token.revoked"
    | "mcp.oauth.refresh_replay_revoked"
    | "mcp.oauth.refresh_concurrent_conflict"
    | "mcp.oauth.error";
  readonly grantType?: OAuthTokenGrantType;
  readonly status: number;
  readonly errorCode?: string;
  readonly oauthCategory?: string;
  readonly oauthReason?: string;
}

export type LockedExchangeResult = {
  readonly response: Response;
  readonly telemetry: OAuthTokenExchangeTelemetry;
};

/** Project only safe diagnostics from the provider's successful token response. */
export function tokenDiagnostics(tokens: {
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}): OAuthTokenDiagnostics {
  const { refresh_token: refreshToken, expires_in: expiresIn, scope } = tokens;
  return {
    refreshTokenIssued:
      typeof refreshToken === "string" && refreshToken.length > 0,
    ...(typeof expiresIn === "number" &&
    Number.isFinite(expiresIn) &&
    expiresIn >= 0
      ? { accessTokenExpiresIn: expiresIn }
      : {}),
    ...(typeof scope === "string"
      ? { offlineAccessGranted: scope.split(/\s+/).includes(offlineScope) }
      : {}),
  };
}
