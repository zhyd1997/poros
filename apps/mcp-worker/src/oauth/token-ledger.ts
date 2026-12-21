import { OAuthError } from "@cloudflare/workers-oauth-provider";
import {
  digest,
  oauthServer,
  ttl,
  type OAuthErrorInfo,
} from "../oauth-provider.js";
import type { McpWorkerBindings } from "../types.js";
import { parseGrantTokenParts } from "./client-auth.js";
import {
  tokenDiagnostics,
  type OAuthTokenExchangeTelemetry,
  type OAuthTokenGrantType,
} from "./telemetry.js";

export type LedgerRecord = {
  readonly kind: string;
  readonly client: string;
  readonly family: string;
  readonly expiry: number;
};

export interface TokenExchangeResult {
  readonly response: Response;
  readonly telemetry: OAuthTokenExchangeTelemetry;
}

class ConcurrentRefreshConflictError extends Error {
  constructor() {
    super("Concurrent refresh token rotation conflict");
    this.name = "ConcurrentRefreshConflictError";
  }
}

export interface TokenLedgerStorage {
  readonly sql: SqlStorage;
  readonly storage: DurableObjectStorage;
  readonly env: McpWorkerBindings;
  readonly ctx: ExecutionContext;
  readonly schedule: () => Promise<void>;
}

async function handleConsumedRefresh(params: {
  readonly ledger: TokenLedgerStorage;
  readonly server: ReturnType<typeof oauthServer>;
  readonly response: Response;
  readonly lastError: OAuthErrorInfo | undefined;
  readonly kvRevokedByCallback: boolean;
  readonly old: LedgerRecord | undefined;
  readonly client: string;
  readonly secret: string;
  readonly grantType: OAuthTokenGrantType;
}): Promise<TokenExchangeResult> {
  const { response, lastError, old, client } = params;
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
    params.ledger.sql.exec("DELETE FROM records WHERE family=?", old.family);
    if (!params.kvRevokedByCallback) {
      const parts = parseGrantTokenParts(params.secret);
      if (parts) {
        await params.server
          .getOAuthApi(params.ledger.env)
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
      grantType: params.grantType,
      status: response.status,
      errorCode: lastError?.code ?? "invalid_grant",
      oauthCategory: lastError?.internal?.category,
      oauthReason: lastError?.internal?.reason,
    },
  };
}

async function handleRevocation(params: {
  readonly ledger: TokenLedgerStorage;
  readonly server: ReturnType<typeof oauthServer>;
  readonly response: Response;
  readonly old: LedgerRecord | undefined;
  readonly client: string;
  readonly key: string;
  readonly secret: string;
}): Promise<TokenExchangeResult> {
  const { old, client, key, secret } = params;
  if (old?.client === client) {
    if (
      old.kind === "refresh" ||
      old.kind === "previous" ||
      old.kind === "used"
    ) {
      if (old.kind === "used") {
        const parts = parseGrantTokenParts(secret);
        if (parts) {
          await params.server
            .getOAuthApi(params.ledger.env)
            .revokeGrant(parts.grantId, parts.userId)
            .catch(() => {});
        }
      }
      params.ledger.sql.exec("DELETE FROM records WHERE family=?", old.family);
    } else if (old.kind === "access") {
      params.ledger.sql.exec("DELETE FROM records WHERE id=?", key);
    }
  }
  return {
    response: params.response,
    telemetry: {
      event: "mcp.oauth.token.revoked",
      grantType: "revocation",
      status: params.response.status,
    },
  };
}

function invalidGrantResult(
  grantType: OAuthTokenGrantType,
  refresh: boolean,
): TokenExchangeResult {
  return {
    response: Response.json({ error: "invalid_grant" }, { status: 400 }),
    telemetry: {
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
    },
  };
}

function concurrentConflictResult(): TokenExchangeResult {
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

function isGrantStateAllowed(
  revoke: boolean,
  refresh: boolean,
  isConsumedRefresh: boolean,
  kind: string | undefined,
): boolean {
  if (revoke || isConsumedRefresh) return true;
  return refresh ? kind === "refresh" : kind === "pending";
}

function createExchangeServer(params: {
  readonly env: McpWorkerBindings;
  readonly isConsumedRefresh: boolean;
  readonly isConcurrentInFlight: boolean;
  readonly onError: (info: OAuthErrorInfo) => void;
  readonly onKvRevoke: () => void;
}) {
  return oauthServer(params.env, {
    onOAuthError: params.onError,
    ...(params.isConsumedRefresh
      ? {
          beforeTokenExchange: () => {
            if (params.isConcurrentInFlight) {
              throw new ConcurrentRefreshConflictError();
            }
            params.onKvRevoke();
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
}

export async function runLockedTokenExchange(params: {
  readonly ledger: TokenLedgerStorage;
  readonly request: Request;
  readonly grantType: OAuthTokenGrantType;
  readonly revoke: boolean;
  readonly refresh: boolean;
  readonly client: string;
  readonly secret: string;
  readonly key: string;
  readonly initial: LedgerRecord | undefined;
  readonly old: LedgerRecord | undefined;
}): Promise<TokenExchangeResult> {
  const { ledger, revoke, refresh, old, initial, grantType } = params;
  const isConsumedRefresh =
    !revoke && refresh && (old?.kind === "previous" || old?.kind === "used");
  const isConcurrentInFlight =
    !revoke &&
    refresh &&
    initial?.kind === "refresh" &&
    old?.kind === "previous";
  if (!isGrantStateAllowed(revoke, refresh, isConsumedRefresh, old?.kind)) {
    return invalidGrantResult(grantType, refresh);
  }
  await ledger.schedule();
  let lastError: OAuthErrorInfo | undefined;
  let kvRevokedByCallback = false;
  const server = createExchangeServer({
    env: ledger.env,
    isConsumedRefresh,
    isConcurrentInFlight,
    onError: (info) => {
      lastError = info;
    },
    onKvRevoke: () => {
      kvRevokedByCallback = true;
    },
  });
  let response: Response;
  try {
    response = await server.fetch(params.request, ledger.env, ledger.ctx);
  } catch (error) {
    if (error instanceof ConcurrentRefreshConflictError) {
      return concurrentConflictResult();
    }
    throw error;
  }
  if (isConsumedRefresh && !isConcurrentInFlight) {
    return handleConsumedRefresh({
      ...params,
      server,
      response,
      lastError,
      kvRevokedByCallback,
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
  return revoke
    ? handleRevocation({ ...params, server, response })
    : persistIssuedTokens({ ...params, response });
}

async function persistIssuedTokens(params: {
  readonly ledger: TokenLedgerStorage;
  readonly response: Response;
  readonly refresh: boolean;
  readonly grantType: OAuthTokenGrantType;
  readonly client: string;
  readonly key: string;
  readonly old: LedgerRecord | undefined;
}): Promise<TokenExchangeResult> {
  const { ledger, refresh, key, old, client } = params;
  const tokens = await params.response.clone().json<{
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  }>();
  const accessKey = await digest(tokens.access_token);
  const refreshKey = tokens.refresh_token
    ? await digest(tokens.refresh_token)
    : undefined;
  const family = refresh ? old!.family : crypto.randomUUID();
  const now = Date.now();
  const expires = refresh
    ? old!.expiry
    : now + ttl(ledger.env.MCP_OAUTH_REFRESH_TTL, 2592000, 2592000) * 1000;
  ledger.storage.transactionSync(() => {
    if (refresh) {
      ledger.sql.exec(
        "UPDATE records SET kind='used' WHERE family=? AND kind='previous'",
        family,
      );
      ledger.sql.exec("UPDATE records SET kind='previous' WHERE id=?", key);
    } else {
      ledger.sql.exec("DELETE FROM records WHERE id=?", key);
    }
    ledger.sql.exec(
      "INSERT INTO records VALUES (?,'access',?,?,?)",
      accessKey,
      client,
      family,
      Math.min(expires, now + tokens.expires_in * 1000),
    );
    if (refreshKey) {
      ledger.sql.exec(
        "INSERT INTO records VALUES (?,'refresh',?,?,?)",
        refreshKey,
        client,
        family,
        expires,
      );
    }
  });
  return {
    response: params.response,
    telemetry: {
      event: refresh ? "mcp.oauth.token.refreshed" : "mcp.oauth.token.issued",
      grantType: params.grantType,
      ...tokenDiagnostics(tokens),
      status: params.response.status,
    },
  };
}
