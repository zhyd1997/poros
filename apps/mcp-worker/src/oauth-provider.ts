import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import type { McpWorkerBindings } from "./types.js";

/** All scopes the authorization server accepts, including offline refresh. */
export const scopes = ["poros:read", "poros:search", "offline_access"];

/**
 * Resource execution permissions advertised on protected-resource metadata and
 * the default MCP WWW-Authenticate challenge. `offline_access` is intentionally
 * excluded: it is a refresh grant, not a resource permission.
 */
export const resourceScopes = ["poros:read", "poros:search"] as const;

/** Space-delimited challenge scope for initial MCP authentication and search step-up. */
export const defaultResourceChallengeScope = resourceScopes.join(" ");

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

export interface OAuthServerOptions {
  readonly callerKey?: string;
  readonly onOAuthError?: (info: {
    readonly code: string;
    readonly status: number;
    readonly internal?: {
      readonly category: string;
      readonly reason: string;
    };
  }) => void;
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
      if (!(await coordinator(env).admitRegistration(options.callerKey))) {
        return {
          code: "temporarily_unavailable",
          status: 429,
          description: "Client registration limit reached",
        };
      }
    },
    tokenExchangeCallback: ({ requestedScope }) =>
      requestedScope.includes("offline_access") ? {} : { refreshTokenTTL: 0 },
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
