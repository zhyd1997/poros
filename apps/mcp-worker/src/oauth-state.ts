import { DurableObject } from "cloudflare:workers";
import { digest, oauthServer, ttl } from "./oauth-provider.js";
import type { McpWorkerBindings } from "./types.js";

// KV holds the provider's encrypted records. This single writer owns the
// authorization decisions that require immediate consistency across edge locations.
export class OAuthState extends DurableObject<McpWorkerBindings> {
  private readonly sql = this.ctx.storage.sql;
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

  async admitRegistration() {
    const day = Math.floor(Date.now() / 86400000);
    await this.schedule();
    return (
      this.sql
        .exec(
          "INSERT INTO records(id,expiry,kind) VALUES (?,?,1) ON CONFLICT(id) DO UPDATE SET kind=CAST(kind AS INTEGER)+1 WHERE CAST(kind AS INTEGER)<100 RETURNING id",
          "registration:" + day,
          (day + 1) * 86400000,
        )
        .toArray().length === 1
    );
  }

  active(id: string) {
    return this.record(id)?.kind === "access";
  }

  async exchange(request: Request) {
    // Serialize the provider call with the ledger update. No credential is returned
    // until the resulting allowlist is durable. Failure can require new consent.
    return this.ctx.blockConcurrencyWhile(async () => {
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
      const key = await digest(secret);
      const old = this.record(key);
      if (
        !revoke &&
        (refresh ? old?.kind !== "refresh" : old?.kind !== "pending")
      )
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      let client = form.get("client_id");
      const auth = request.headers.get("authorization");
      if (auth) {
        if (!/^Basic /i.test(auth) || client)
          return Response.json({ error: "invalid_client" }, { status: 401 });
        try {
          client = decodeURIComponent(atob(auth.slice(6)).split(":")[0]!);
        } catch {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
      }
      if (!client)
        return Response.json({ error: "invalid_client" }, { status: 401 });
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
