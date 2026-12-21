import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { offlineScope, supportedScopes } from "./oauth-scopes.js";
import { dcrLimit, issuer, ttl } from "./oauth/discovery.js";
import { validateClientRegistrationMetadata } from "./oauth/registration.js";
import type { McpWorkerBindings } from "./types.js";

export {
  dcrLimit,
  digest,
  hasControlCharacter,
  issuer,
  metadataPath,
  ttl,
} from "./oauth/discovery.js";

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
    scopesSupported: [...supportedScopes],
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: false,
    accessTokenTTL: ttl(env.MCP_OAUTH_ACCESS_TTL, 900, 3600),
    refreshTokenTTL: ttl(env.MCP_OAUTH_REFRESH_TTL, 2592000, 2592000),
    clientRegistrationTTL: 90 * 86400,
    clientRegistrationCallback: async ({ clientMetadata: m }) => {
      if (!validateClientRegistrationMetadata(m)) {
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
      return callbackOptions.requestedScope.includes(offlineScope)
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
