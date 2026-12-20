import { OAuthError } from "@cloudflare/workers-oauth-provider";
import {
  digest,
  oauthServer,
  ttl,
  type OAuthErrorInfo,
} from "./oauth-provider.js";
import {
  ConcurrentRefreshConflictError,
  parseGrantTokenParts,
} from "./oauth-state-parse.js";
import {
  tokenDiagnostics,
  type LockedExchangeResult,
  type OAuthTokenGrantType,
} from "./oauth-state-diagnostics.js";
import type { McpWorkerBindings } from "./types.js";

export type TokenRecord = {
  kind: string;
  client: string;
  family: string;
  expiry: number;
};

export interface OAuthStateStore {
  readonly env: McpWorkerBindings;
  readonly ctx: DurableObjectState;
  readonly sql: SqlStorage;
  record(id: string): TokenRecord | undefined;
  schedule(): Promise<void>;
}

export function invalidTokenResponse(
  telemetry: LockedExchangeResult["telemetry"],
): LockedExchangeResult {
  return {
    response: Response.json(
      { error: telemetry.errorCode ?? "invalid_request" },
      { status: telemetry.status },
    ),
    telemetry,
  };
}

export async function completeLockedExchange(
  store: OAuthStateStore,
  params: {
    readonly request: Request;
    readonly secret: string;
    readonly key: string;
    readonly client: string;
    readonly grantType: OAuthTokenGrantType;
    readonly revoke: boolean;
    readonly refresh: boolean;
    readonly initial: TokenRecord | undefined;
  },
): Promise<LockedExchangeResult> {
  const { request, secret, key, client, grantType, revoke, refresh, initial } =
    params;
  const old = store.record(key);
  const isConsumedRefresh =
    !revoke && refresh && (old?.kind === "previous" || old?.kind === "used");
  // Distinguish simultaneous in-flight refresh races (which observed the
  // token as active before queuing on the family lock) from post-rotation
  // replays (which arrived after rotation had already completed).
  const isConcurrentInFlight =
    !revoke &&
    refresh &&
    initial?.kind === "refresh" &&
    old?.kind === "previous";

  if (
    !revoke &&
    !isConsumedRefresh &&
    (refresh ? old?.kind !== "refresh" : old?.kind !== "pending")
  ) {
    return invalidTokenResponse({
      event: "mcp.oauth.error",
      grantType,
      status: 400,
      errorCode: "invalid_grant",
      oauthCategory: refresh
        ? "refresh-token-grant"
        : "authorization-code-grant",
      oauthReason: refresh
        ? "refresh_token_not_active"
        : "code_not_found_or_expired",
    });
  }

  await store.schedule();
  let lastError: OAuthErrorInfo | undefined;
  let kvRevokedByCallback = false;
  const server = oauthServer(store.env, {
    onOAuthError: (info) => {
      lastError = info;
    },
    ...(isConsumedRefresh
      ? {
          beforeTokenExchange: () => {
            if (isConcurrentInFlight) {
              throw new ConcurrentRefreshConflictError();
            }
            kvRevokedByCallback = true;
            throw new OAuthError("invalid_grant", {
              description: "Refresh token reuse detected",
              internal: {
                category: "refresh-token-grant",
                reason: "refresh_token_replayed",
              },
            });
          },
        }
      : {}),
  });

  let response: Response;
  try {
    response = await server.fetch(
      request,
      store.env,
      store.ctx as Pick<ExecutionContext, "waitUntil"> as ExecutionContext,
    );
  } catch (error) {
    if (error instanceof ConcurrentRefreshConflictError) {
      return {
        response: Response.json({ error: "invalid_grant" }, { status: 400 }),
        telemetry: {
          event: "mcp.oauth.refresh_concurrent_conflict",
          grantType: "refresh_token",
          status: 400,
          errorCode: "invalid_grant",
          oauthCategory: "refresh-token-grant",
          oauthReason: "refresh_token_concurrent_conflict",
        },
      };
    }
    throw error;
  }

  if (isConsumedRefresh && !isConcurrentInFlight) {
    return handleConsumedRefresh(store, {
      response,
      lastError,
      old,
      client,
      secret,
      server,
      kvRevokedByCallback,
      grantType,
    });
  }

  if (!response.ok) {
    return {
      response,
      telemetry: {
        event: "mcp.oauth.error",
        grantType,
        status: response.status,
        errorCode: lastError?.code ?? "invalid_request",
        oauthCategory: lastError?.internal?.category,
        oauthReason: lastError?.internal?.reason,
      },
    };
  }

  if (revoke) {
    return handleRevocation(store, {
      response,
      old,
      client,
      secret,
      key,
      server,
    });
  }

  return persistIssuedTokens(store, {
    response,
    old,
    client,
    key,
    refresh,
    grantType,
  });
}

async function handleConsumedRefresh(
  store: OAuthStateStore,
  params: {
    readonly response: Response;
    readonly lastError: OAuthErrorInfo | undefined;
    readonly old: TokenRecord | undefined;
    readonly client: string;
    readonly secret: string;
    readonly server: ReturnType<typeof oauthServer>;
    readonly kvRevokedByCallback: boolean;
    readonly grantType: OAuthTokenGrantType;
  },
): Promise<LockedExchangeResult> {
  const {
    response,
    lastError,
    old,
    client,
    secret,
    server,
    kvRevokedByCallback,
    grantType,
  } = params;
  // Client authentication (and confidential client secret verification)
  // has already run inside workers-oauth-provider. Never revoke a token
  // family when client authentication failed or the caller does not own
  // the grant.
  const clientAuthFailed =
    response.status === 401 ||
    lastError?.internal?.category === "client-authentication" ||
    lastError?.internal?.category === "client-id-metadata-document" ||
    lastError?.internal?.reason === "grant_type_not_registered";
  if (
    !clientAuthFailed &&
    old?.client === client &&
    old.family &&
    lastError?.internal?.reason !== "client_mismatch"
  ) {
    store.sql.exec("DELETE FROM records WHERE family=?", old.family);
    if (!kvRevokedByCallback) {
      const parts = parseGrantTokenParts(secret);
      if (parts) {
        await server
          .getOAuthApi(store.env)
          .revokeGrant(parts.grantId, parts.userId)
          .catch(() => {});
      }
    }
    return {
      response: Response.json({ error: "invalid_grant" }, { status: 400 }),
      telemetry: {
        event: "mcp.oauth.refresh_replay_revoked",
        grantType: "refresh_token",
        status: 400,
        errorCode: "invalid_grant",
        oauthCategory: "refresh-token-grant",
        oauthReason: "refresh_token_replayed",
      },
    };
  }
  return {
    response,
    telemetry: {
      event: "mcp.oauth.error",
      grantType,
      status: response.status,
      errorCode: lastError?.code ?? "invalid_grant",
      oauthCategory: lastError?.internal?.category,
      oauthReason: lastError?.internal?.reason,
    },
  };
}

async function handleRevocation(
  store: OAuthStateStore,
  params: {
    readonly response: Response;
    readonly old: TokenRecord | undefined;
    readonly client: string;
    readonly secret: string;
    readonly key: string;
    readonly server: ReturnType<typeof oauthServer>;
  },
): Promise<LockedExchangeResult> {
  const { response, old, client, secret, key, server } = params;
  if (old?.client === client) {
    if (
      old.kind === "refresh" ||
      old.kind === "previous" ||
      old.kind === "used"
    ) {
      if (old.kind === "used") {
        const parts = parseGrantTokenParts(secret);
        if (parts) {
          await server
            .getOAuthApi(store.env)
            .revokeGrant(parts.grantId, parts.userId)
            .catch(() => {});
        }
      }
      store.sql.exec("DELETE FROM records WHERE family=?", old.family);
    } else if (old.kind === "access") {
      store.sql.exec("DELETE FROM records WHERE id=?", key);
    }
  }
  return {
    response,
    telemetry: {
      event: "mcp.oauth.token.revoked",
      grantType: "revocation",
      status: response.status,
    },
  };
}

async function persistIssuedTokens(
  store: OAuthStateStore,
  params: {
    readonly response: Response;
    readonly old: TokenRecord | undefined;
    readonly client: string;
    readonly key: string;
    readonly refresh: boolean;
    readonly grantType: OAuthTokenGrantType;
  },
): Promise<LockedExchangeResult> {
  const { response, old, client, key, refresh, grantType } = params;
  const tokens = await response.clone().json<{
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  }>();
  const accessKey = await digest(tokens.access_token);
  const refreshKey =
    tokens.refresh_token && (await digest(tokens.refresh_token));
  const family = refresh ? old!.family : crypto.randomUUID();
  const now = Date.now();
  const expires = refresh
    ? old!.expiry
    : now + ttl(store.env.MCP_OAUTH_REFRESH_TTL, 2592000, 2592000) * 1000;
  store.ctx.storage.transactionSync(() => {
    if (refresh) {
      // Retain every rotated refresh token hash until grant expiry so
      // replaying any ancestor generation (e.g. RT0 after RT0 -> RT1 -> RT2)
      // still maps to the active token family and triggers revocation.
      store.sql.exec(
        "UPDATE records SET kind='used' WHERE family=? AND kind='previous'",
        family,
      );
      store.sql.exec("UPDATE records SET kind='previous' WHERE id=?", key);
    } else {
      store.sql.exec("DELETE FROM records WHERE id=?", key);
    }
    store.sql.exec(
      "INSERT INTO records VALUES (?,'access',?,?,?)",
      accessKey,
      client,
      family,
      Math.min(expires, now + tokens.expires_in * 1000),
    );
    if (refreshKey)
      store.sql.exec(
        "INSERT INTO records VALUES (?,'refresh',?,?,?)",
        refreshKey,
        client,
        family,
        expires,
      );
  });
  return {
    response,
    telemetry: {
      event: refresh ? "mcp.oauth.token.refreshed" : "mcp.oauth.token.issued",
      grantType,
      ...tokenDiagnostics(tokens),
      status: response.status,
    },
  };
}
