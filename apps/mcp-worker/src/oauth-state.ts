import { OAuthError } from "@cloudflare/workers-oauth-provider";
import { DurableObject } from "cloudflare:workers";
import {
  dcrLimit,
  digest,
  hasOfflineAccessScope,
  oauthServer,
  ttl,
  type OAuthErrorInfo,
} from "./oauth-provider.js";
import type { McpWorkerBindings } from "./types.js";

export type OAuthTokenGrantType =
  | "authorization_code"
  | "refresh_token"
  | "revocation";

export interface OAuthTokenExchangeTelemetry {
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
  readonly refreshTokenIssued?: boolean;
  readonly accessTokenExpiresIn?: number;
  readonly offlineAccessGranted?: boolean;
}

class ConcurrentRefreshConflictError extends Error {
  constructor() {
    super("Concurrent refresh token rotation conflict");
    this.name = "ConcurrentRefreshConflictError";
  }
}

type ClientAuthResult =
  | {
      readonly ok: true;
      readonly clientId: string;
      readonly usedBasic: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401;
      readonly error: string;
      readonly reason: string;
      readonly usedBasic: boolean;
    };

function parseGrantTokenParts(
  token: string,
): { readonly userId: string; readonly grantId: string } | null {
  const parts = token.split(":");
  if (parts.length !== 3 || !parts[0] || !parts[1]) return null;
  return { userId: parts[0], grantId: parts[1] };
}

function parseBasicClientId(header: string): string | null {
  const schemeEnd = header.search(/[ \t]/);
  if (schemeEnd === -1) return null;
  if (header.slice(0, schemeEnd).toLowerCase() !== "basic") return null;
  const encoded = header.slice(schemeEnd).trim();
  if (!encoded || /[ \t]/.test(encoded)) return null;
  try {
    const decoded = atob(encoded);
    const separator = decoded.indexOf(":");
    if (separator === -1) return null;
    const clientId = decodeURIComponent(
      decoded.slice(0, separator).replaceAll("+", " "),
    );
    return clientId || null;
  } catch {
    return null;
  }
}

function extractTokenClient(
  form: URLSearchParams,
  auth: string | null,
): ClientAuthResult {
  const bodyClient = form.get("client_id");
  if (auth) {
    const schemeEnd = auth.search(/[ \t]/);
    const scheme = (
      schemeEnd === -1 ? auth : auth.slice(0, schemeEnd)
    ).toLowerCase();
    if (scheme !== "basic")
      return {
        ok: false,
        status: 401,
        error: "invalid_client",
        reason: "unsupported_auth_scheme",
        usedBasic: false,
      };
    if (bodyClient || form.has("client_secret"))
      return {
        ok: false,
        status: 400,
        error: "invalid_request",
        reason: "multiple_authentication_methods",
        usedBasic: true,
      };
    const clientId = parseBasicClientId(auth);
    if (!clientId)
      return {
        ok: false,
        status: 401,
        error: "invalid_client",
        reason: "malformed_basic_credentials",
        usedBasic: true,
      };
    return { ok: true, clientId, usedBasic: true };
  }
  if (!bodyClient)
    return {
      ok: false,
      status: 401,
      error: "invalid_client",
      reason: "client_id_missing",
      usedBasic: false,
    };
  return { ok: true, clientId: bodyClient, usedBasic: false };
}

// KV holds the provider's encrypted records. This single writer owns the
// authorization decisions that require immediate consistency across edge locations.
export class OAuthState extends DurableObject<McpWorkerBindings> {
  private readonly sql = this.ctx.storage.sql;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(ctx: DurableObjectState, env: McpWorkerBindings) {
    super(ctx, env);
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, kind TEXT, client TEXT, family TEXT, expiry INTEGER NOT NULL)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS expiry ON records(expiry)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS family ON records(family)");
  }

  private record(id: string) {
    return this.sql
      .exec<{ kind: string; client: string; family: string; expiry: number }>(
        "SELECT kind, client, family, expiry FROM records WHERE id=? AND expiry>?",
        id,
        Date.now(),
      )
      .toArray()[0];
  }

  private async withLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => current);
    this.locks.set(lockKey, tail);
    await prior;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(lockKey) === tail) this.locks.delete(lockKey);
    }
  }

  async alarm() {
    this.sql.exec("DELETE FROM records WHERE expiry<=?", Date.now());
    const next = this.sql
      .exec<{ expiry: number | null }>(
        "SELECT MIN(expiry) AS expiry FROM records",
      )
      .one().expiry;
    if (next !== null)
      await this.ctx.storage.setAlarm(
        Math.min(Date.now() + 3600000, Math.max(Date.now() + 60000, next)),
      );
  }

  private async schedule() {
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(Date.now() + 60000);
  }

  async claim(id: string, seconds: number) {
    await this.schedule();
    return (
      this.sql
        .exec(
          "INSERT OR IGNORE INTO records(id,expiry) VALUES (?,?) RETURNING id",
          id,
          Date.now() + seconds * 1000,
        )
        .toArray().length === 1
    );
  }

  async registerCode(id: string) {
    await this.schedule();
    this.sql.exec(
      "INSERT INTO records(id,kind,expiry) VALUES (?,'pending',?)",
      id,
      Date.now() + 300000,
    );
  }

  async admitRegistration(
    callerKey?: string,
    limits?: {
      readonly globalLimit?: number;
      readonly perCallerLimit?: number;
    },
  ) {
    const globalLimit =
      limits?.globalLimit ?? dcrLimit(this.env.MCP_OAUTH_DCR_DAILY_LIMIT, 100);
    const perCallerLimit = Math.min(
      globalLimit,
      limits?.perCallerLimit ??
        dcrLimit(this.env.MCP_OAUTH_DCR_PER_CALLER_DAILY_LIMIT, 20),
    );
    const scopedCallerKey = callerKey?.startsWith("ip:")
      ? callerKey
      : undefined;
    const day = Math.floor(Date.now() / 86400000);
    const expiry = (day + 1) * 86400000;
    await this.schedule();
    return this.ctx.storage.transactionSync(() => {
      if (scopedCallerKey) {
        const callerAdmitted =
          this.sql
            .exec(
              "INSERT INTO records(id,expiry,kind) VALUES (?,?,1) ON CONFLICT(id) DO UPDATE SET kind=CAST(kind AS INTEGER)+1 WHERE CAST(kind AS INTEGER)<? RETURNING id",
              `registration-caller:${day}:${scopedCallerKey}`,
              expiry,
              perCallerLimit,
            )
            .toArray().length === 1;
        if (!callerAdmitted) return false;
      }
      const globalAdmitted =
        this.sql
          .exec(
            "INSERT INTO records(id,expiry,kind) VALUES (?,?,1) ON CONFLICT(id) DO UPDATE SET kind=CAST(kind AS INTEGER)+1 WHERE CAST(kind AS INTEGER)<? RETURNING id",
            "registration:" + day,
            expiry,
            globalLimit,
          )
          .toArray().length === 1;
      if (!globalAdmitted) {
        if (scopedCallerKey) {
          this.sql.exec(
            "UPDATE records SET kind=CAST(kind AS INTEGER)-1 WHERE id=? AND CAST(kind AS INTEGER)>0",
            `registration-caller:${day}:${scopedCallerKey}`,
          );
        }
        return false;
      }
      return true;
    });
  }

  active(id: string) {
    return this.record(id)?.kind === "access";
  }

  async exchange(request: Request): Promise<Response> {
    const { response } = await this.exchangeWithTelemetry(request);
    return response;
  }

  async exchangeWithTelemetry(request: Request): Promise<{
    readonly response: Response;
    readonly telemetry: OAuthTokenExchangeTelemetry;
  }> {
    const form = new URLSearchParams(await request.clone().text());
    if ([...form.keys()].some((k) => form.getAll(k).length !== 1))
      return {
        response: Response.json({ error: "invalid_request" }, { status: 400 }),
        telemetry: {
          event: "mcp.oauth.error",
          status: 400,
          errorCode: "invalid_request",
          oauthCategory: "token-endpoint-request",
          oauthReason: "duplicate_parameter",
        },
      };
    const revoke = form.has("token");
    const refresh = form.get("grant_type") === "refresh_token";
    const grantType: OAuthTokenGrantType = revoke
      ? "revocation"
      : refresh
        ? "refresh_token"
        : "authorization_code";
    const secret = form.get(
      revoke ? "token" : refresh ? "refresh_token" : "code",
    );
    if (!secret || secret.length > 1024 || (revoke && form.has("grant_type")))
      return {
        response: Response.json({ error: "invalid_request" }, { status: 400 }),
        telemetry: {
          event: "mcp.oauth.error",
          grantType,
          status: 400,
          errorCode: "invalid_request",
          oauthCategory: "token-endpoint-request",
          oauthReason: "invalid_token_request",
        },
      };
    const clientAuth = extractTokenClient(
      form,
      request.headers.get("authorization"),
    );
    if (!clientAuth.ok) {
      return {
        response: Response.json(
          { error: clientAuth.error },
          {
            status: clientAuth.status,
            ...(clientAuth.status === 401 && clientAuth.usedBasic
              ? { headers: { "www-authenticate": "Basic" } }
              : {}),
          },
        ),
        telemetry: {
          event: "mcp.oauth.error",
          grantType,
          status: clientAuth.status,
          errorCode: clientAuth.error,
          oauthCategory: "client-authentication",
          oauthReason: clientAuth.reason,
        },
      };
    }
    const client = clientAuth.clientId;
    const key = await digest(secret);
    const initial = this.record(key);
    const lockKey = initial?.family
      ? "family:" + initial.family
      : "token:" + key;

    // Serialize conflicting mutations for the same code or token family without
    // blocking read-only active() checks or unrelated callers on KV I/O.
    return this.withLock(lockKey, async () => {
      const old = this.record(key);
      const isConsumedRefresh =
        !revoke &&
        refresh &&
        (old?.kind === "previous" || old?.kind === "used");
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

      await this.schedule();
      let lastError: OAuthErrorInfo | undefined;
      let kvRevokedByCallback = false;
      const server = oauthServer(this.env, {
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
          this.env,
          this.ctx as Pick<ExecutionContext, "waitUntil"> as ExecutionContext,
        );
      } catch (error) {
        if (error instanceof ConcurrentRefreshConflictError) {
          return {
            response: Response.json(
              { error: "invalid_grant" },
              { status: 400 },
            ),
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
          this.sql.exec("DELETE FROM records WHERE family=?", old.family);
          if (!kvRevokedByCallback) {
            const parts = parseGrantTokenParts(secret);
            if (parts) {
              await server
                .getOAuthApi(this.env)
                .revokeGrant(parts.grantId, parts.userId)
                .catch(() => {});
            }
          }
          return {
            response: Response.json(
              { error: "invalid_grant" },
              { status: 400 },
            ),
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
                  .getOAuthApi(this.env)
                  .revokeGrant(parts.grantId, parts.userId)
                  .catch(() => {});
              }
            }
            this.sql.exec("DELETE FROM records WHERE family=?", old.family);
          } else if (old.kind === "access") {
            this.sql.exec("DELETE FROM records WHERE id=?", key);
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

      const tokens = await response.clone().json<{
        access_token: string;
        refresh_token?: string;
        expires_in: number;
        scope?: string;
      }>();
      const accessKey = await digest(tokens.access_token);
      const refreshKey =
        tokens.refresh_token && (await digest(tokens.refresh_token));
      const refreshTokenIssued =
        typeof tokens.refresh_token === "string" &&
        tokens.refresh_token.length > 0;
      const accessTokenExpiresIn =
        typeof tokens.expires_in === "number" &&
        Number.isFinite(tokens.expires_in)
          ? tokens.expires_in
          : undefined;
      const offlineAccessGranted =
        typeof tokens.scope === "string"
          ? hasOfflineAccessScope(tokens.scope.split(/\s+/).filter(Boolean))
          : undefined;
      const family = refresh ? old!.family : crypto.randomUUID();
      const now = Date.now();
      const expires = refresh
        ? old!.expiry
        : now + ttl(this.env.MCP_OAUTH_REFRESH_TTL, 2592000, 2592000) * 1000;
      this.ctx.storage.transactionSync(() => {
        if (refresh) {
          // Retain every rotated refresh token hash until grant expiry so
          // replaying any ancestor generation (e.g. RT0 after RT0 -> RT1 -> RT2)
          // still maps to the active token family and triggers revocation.
          this.sql.exec(
            "UPDATE records SET kind='used' WHERE family=? AND kind='previous'",
            family,
          );
          this.sql.exec("UPDATE records SET kind='previous' WHERE id=?", key);
        } else {
          this.sql.exec("DELETE FROM records WHERE id=?", key);
        }
        this.sql.exec(
          "INSERT INTO records VALUES (?,'access',?,?,?)",
          accessKey,
          client,
          family,
          Math.min(expires, now + tokens.expires_in * 1000),
        );
        if (refreshKey)
          this.sql.exec(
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
          event: refresh
            ? "mcp.oauth.token.refreshed"
            : "mcp.oauth.token.issued",
          grantType,
          status: response.status,
          refreshTokenIssued,
          ...(accessTokenExpiresIn !== undefined
            ? { accessTokenExpiresIn }
            : {}),
          ...(offlineAccessGranted !== undefined
            ? { offlineAccessGranted }
            : {}),
        },
      };
    });
  }
}
