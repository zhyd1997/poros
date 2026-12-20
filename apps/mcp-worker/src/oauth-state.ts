import { DurableObject } from "cloudflare:workers";
import { dcrLimit, digest } from "./oauth-provider.js";
import { parseTokenExchangeRequest } from "./oauth/client-auth.js";
import {
  tokenDiagnostics,
  type OAuthTokenExchangeTelemetry,
  type OAuthTokenGrantType,
} from "./oauth/telemetry.js";
import {
  runLockedTokenExchange,
  type LedgerRecord,
} from "./oauth/token-ledger.js";
import type { McpWorkerBindings } from "./types.js";

export {
  tokenDiagnostics,
  type OAuthTokenExchangeTelemetry,
  type OAuthTokenGrantType,
};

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

  private record(id: string): LedgerRecord | undefined {
    return this.sql
      .exec<LedgerRecord>(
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
    if (next !== null) {
      await this.ctx.storage.setAlarm(
        Math.min(Date.now() + 3600000, Math.max(Date.now() + 60000, next)),
      );
    }
  }

  private async schedule() {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + 60000);
    }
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
    const parsed = await parseTokenExchangeRequest(request);
    if (!parsed.ok) {
      return { response: parsed.response, telemetry: parsed.telemetry };
    }
    const key = await digest(parsed.secret);
    const initial = this.record(key);
    const lockKey = initial?.family
      ? "family:" + initial.family
      : "token:" + key;
    return this.withLock(lockKey, async () =>
      runLockedTokenExchange({
        ledger: {
          sql: this.sql,
          storage: this.ctx.storage,
          env: this.env,
          ctx: this.ctx as Pick<
            ExecutionContext,
            "waitUntil"
          > as ExecutionContext,
          schedule: () => this.schedule(),
        },
        request,
        grantType: parsed.grantType,
        revoke: parsed.revoke,
        refresh: parsed.refresh,
        client: parsed.client,
        secret: parsed.secret,
        key,
        initial,
        old: this.record(key),
      }),
    );
  }
}
