import { DurableObject } from "cloudflare:workers";
import { digest, oauthServer, ttl } from "./oauth-provider.js";
import type { McpWorkerBindings } from "./types.js";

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
      readonly usedBasic: boolean;
    };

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
        usedBasic: false,
      };
    if (bodyClient || form.has("client_secret"))
      return {
        ok: false,
        status: 400,
        error: "invalid_request",
        usedBasic: true,
      };
    const clientId = parseBasicClientId(auth);
    if (!clientId)
      return {
        ok: false,
        status: 401,
        error: "invalid_client",
        usedBasic: true,
      };
    return { ok: true, clientId, usedBasic: true };
  }
  if (!bodyClient)
    return {
      ok: false,
      status: 401,
      error: "invalid_client",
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

  async admitRegistration(callerKey?: string) {
    const day = Math.floor(Date.now() / 86400000);
    const expiry = (day + 1) * 86400000;
    await this.schedule();
    return this.ctx.storage.transactionSync(() => {
      if (callerKey) {
        const callerAdmitted =
          this.sql
            .exec(
              "INSERT INTO records(id,expiry,kind) VALUES (?,?,1) ON CONFLICT(id) DO UPDATE SET kind=CAST(kind AS INTEGER)+1 WHERE CAST(kind AS INTEGER)<20 RETURNING id",
              `registration-caller:${day}:${callerKey}`,
              expiry,
            )
            .toArray().length === 1;
        if (!callerAdmitted) return false;
      }
      const globalAdmitted =
        this.sql
          .exec(
            "INSERT INTO records(id,expiry,kind) VALUES (?,?,1) ON CONFLICT(id) DO UPDATE SET kind=CAST(kind AS INTEGER)+1 WHERE CAST(kind AS INTEGER)<100 RETURNING id",
            "registration:" + day,
            expiry,
          )
          .toArray().length === 1;
      if (!globalAdmitted) {
        if (callerKey) {
          this.sql.exec(
            "UPDATE records SET kind=CAST(kind AS INTEGER)-1 WHERE id=? AND CAST(kind AS INTEGER)>0",
            `registration-caller:${day}:${callerKey}`,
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

  async exchange(request: Request) {
    const form = new URLSearchParams(await request.clone().text());
    if ([...form.keys()].some((k) => form.getAll(k).length !== 1))
      return Response.json({ error: "invalid_request" }, { status: 400 });
    const revoke = form.has("token");
    const refresh = form.get("grant_type") === "refresh_token";
    const secret = form.get(
      revoke ? "token" : refresh ? "refresh_token" : "code",
    );
    if (!secret || secret.length > 1024 || (revoke && form.has("grant_type")))
      return Response.json({ error: "invalid_request" }, { status: 400 });
    const clientAuth = extractTokenClient(
      form,
      request.headers.get("authorization"),
    );
    if (!clientAuth.ok) {
      return Response.json(
        { error: clientAuth.error },
        {
          status: clientAuth.status,
          ...(clientAuth.status === 401 && clientAuth.usedBasic
            ? { headers: { "www-authenticate": "Basic" } }
            : {}),
        },
      );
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
      if (!revoke) {
        if (refresh && old?.kind === "previous") {
          // OAuth 2.1 / RFC 9700 refresh token reuse detection: revoke the
          // entire token family immediately when a rotated token is replayed.
          if (old.client === client && old.family) {
            this.sql.exec("DELETE FROM records WHERE family=?", old.family);
          }
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        if (refresh ? old?.kind !== "refresh" : old?.kind !== "pending")
          return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      await this.schedule();
      const response = await oauthServer(this.env).fetch(
        request,
        this.env,
        this.ctx as Pick<ExecutionContext, "waitUntil"> as ExecutionContext,
      );
      if (!response.ok) return response;
      if (revoke) {
        if (old?.client === client) {
          if (old.kind === "refresh" || old.kind === "previous")
            this.sql.exec(
              "DELETE FROM records WHERE family=? AND kind IN ('access','refresh','previous')",
              old.family,
            );
          else if (old.kind === "access")
            this.sql.exec("DELETE FROM records WHERE id=?", key);
        }
        return response;
      }
      const tokens = await response.clone().json<{
        access_token: string;
        refresh_token?: string;
        expires_in: number;
      }>();
      const accessKey = await digest(tokens.access_token);
      const refreshKey =
        tokens.refresh_token && (await digest(tokens.refresh_token));
      const family = refresh ? old!.family : crypto.randomUUID();
      const now = Date.now();
      const expires = refresh
        ? old!.expiry
        : now + ttl(this.env.MCP_OAUTH_REFRESH_TTL, 2592000, 2592000) * 1000;
      this.ctx.storage.transactionSync(() => {
        if (refresh) {
          this.sql.exec(
            "DELETE FROM records WHERE family=? AND kind='previous'",
            family,
          );
          this.sql.exec("UPDATE records SET kind='previous' WHERE id=?", key);
        } else this.sql.exec("DELETE FROM records WHERE id=?", key);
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
      return response;
    });
  }
}
