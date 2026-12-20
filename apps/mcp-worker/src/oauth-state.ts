import { DurableObject } from "cloudflare:workers";
import { dcrLimit, digest } from "./oauth-provider.js";
import { extractTokenClient } from "./oauth-state-parse.js";
import {
  completeLockedExchange,
  invalidTokenResponse,
  type TokenRecord,
} from "./oauth-state-exchange.js";
import {
  tokenDiagnostics,
  type LockedExchangeResult,
  type OAuthTokenExchangeTelemetry,
  type OAuthTokenGrantType,
} from "./oauth-state-diagnostics.js";
import type { McpWorkerBindings } from "./types.js";

export type {
  LockedExchangeResult,
  OAuthTokenExchangeTelemetry,
  OAuthTokenGrantType,
};
export { tokenDiagnostics };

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
      .exec<TokenRecord>(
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

  async exchangeWithTelemetry(request: Request): Promise<LockedExchangeResult> {
    const form = new URLSearchParams(await request.clone().text());
    if ([...form.keys()].some((k) => form.getAll(k).length !== 1))
      return invalidTokenResponse({
        event: "mcp.oauth.error",
        status: 400,
        errorCode: "invalid_request",
        oauthCategory: "token-endpoint-request",
        oauthReason: "duplicate_parameter",
      });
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
      return invalidTokenResponse({
        event: "mcp.oauth.error",
        grantType,
        status: 400,
        errorCode: "invalid_request",
        oauthCategory: "token-endpoint-request",
        oauthReason: "invalid_token_request",
      });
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
    return this.withLock(lockKey, () =>
      completeLockedExchange(
        {
          env: this.env,
          ctx: this.ctx,
          sql: this.sql,
          record: (id) => this.record(id),
          schedule: () => this.schedule(),
        },
        {
          request,
          secret,
          key,
          client,
          grantType,
          revoke,
          refresh,
          initial,
        },
      ),
    );
  }
}
