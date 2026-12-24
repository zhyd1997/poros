import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";
import { digest } from "../src/oauth-provider.js";
import {
  origin,
  redirect,
  resource,
  proof,
  bindings,
  call,
  post,
  expectCompletion,
} from "./oauth-helpers.js";

describe("OAuth refresh and revocation", () => {
  it("revokes the entire token family when a rotated refresh token is replayed and enforces RFC 6749 Basic auth", async () => {
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    bindings.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    );
    const reg = await call("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Confidential Reuse Fixture",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "client_secret_basic",
        grant_types: ["authorization_code", "refresh_token"],
      }),
    });
    expect(reg.status).toBe(201);
    const { client_id: clientId, client_secret: clientSecret } =
      await reg.json<{ client_id: string; client_secret: string }>();
    const basicHeader =
      "Basic " +
      btoa(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
      );

    // Malformed Basic header returns 401 with WWW-Authenticate: Basic.
    const badBasic = await post(
      "/oauth/token",
      { grant_type: "authorization_code", code: "abc" },
      { authorization: "Basic not-a-colon-pair" },
    );
    expect(badBasic.status).toBe(401);
    expect(badBasic.headers.get("www-authenticate")).toBe("Basic");

    // Multiple authentication methods (Basic + body client_id) returns 400 invalid_request.
    const multiAuth = await post(
      "/oauth/token",
      { grant_type: "authorization_code", code: "abc", client_id: clientId },
      { authorization: basicHeader },
    );
    expect(multiAuth.status).toBe(400);
    expect(await multiAuth.json()).toEqual({ error: "invalid_request" });

    // Complete authorization and exchange using Basic auth.
    const verifier = "z".repeat(48);
    const codeChallenge = btoa(
      String.fromCharCode(
        ...new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(verifier),
          ),
        ),
      ),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    const page = await call(
      "/authorize?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: "poros:read offline_access",
          resource,
          state: "reuse-test",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        }),
    );
    const handle = (await page.text()).match(
      /name="handle"\s+value="([^"]+)"/,
    )?.[1];
    const approved = await post(
      "/authorize",
      { handle: handle!, decision: "approve", credential: proof },
      { origin, cookie: page.headers.get("set-cookie")!.split(";")[0]! },
    );
    const callback = await expectCompletion(approved, await approved.text());
    const initial = await (
      await post(
        "/oauth/token",
        {
          grant_type: "authorization_code",
          code: callback.searchParams.get("code")!,
          resource,
          redirect_uri: redirect,
          code_verifier: verifier,
        },
        { authorization: basicHeader },
      )
    ).json<{ access_token: string; refresh_token: string }>();

    // First rotation succeeds.
    const rotatedRes = await post(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: initial.refresh_token,
        resource,
      },
      { authorization: basicHeader },
    );
    expect(rotatedRes.status).toBe(200);
    const rotated = await rotatedRes.json<{
      access_token: string;
      refresh_token: string;
    }>();

    // Replaying the rotated (previous) refresh token fails AND revokes the entire family.
    const replayed = await post(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: initial.refresh_token,
        resource,
      },
      { authorization: basicHeader },
    );
    expect(replayed.status).toBe(400);
    expect(await replayed.json()).toEqual({ error: "invalid_grant" });

    // Both the newly rotated access token and refresh token are now invalidated.
    const afterReplayMcp = await call("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + rotated.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fixture", version: "1" },
        },
      }),
    });
    expect(afterReplayMcp.status).toBe(401);
    const afterReplayRefresh = await post(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: rotated.refresh_token,
        resource,
      },
      { authorization: basicHeader },
    );
    expect(afterReplayRefresh.status).toBe(400);
    expect(await afterReplayRefresh.json()).toEqual({ error: "invalid_grant" });
  });

  it("retains full refresh history, authenticates confidential clients before revoking, and tolerates in-flight concurrent refresh races", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const loggedApp = createMcpWorkerApp({
      logSink: (entry) => logs.push(entry),
    });
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    const envWithKey: McpWorkerBindings = {
      ...bindings,
      MCP_DELEGATION_PRIVATE_JWK: JSON.stringify(
        await crypto.subtle.exportKey("jwk", keys.privateKey),
      ),
    };
    const req = (path: string, init?: RequestInit) =>
      loggedApp.request(
        origin + path,
        init,
        envWithKey,
        createExecutionContext(),
      );
    const formPost = (
      path: string,
      fields: Record<string, string>,
      headers?: Record<string, string>,
    ) =>
      req(path, {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: headers ?? {},
      });
    const mcpCall = (accessToken: string) =>
      req("/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + accessToken,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "fixture", version: "1" },
          },
        }),
      });

    async function authorizeClient(authMethod: "client_secret_basic" | "none") {
      const reg = await req("/oauth/register", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.20",
        },
        body: JSON.stringify({
          client_name: `Fixture-${authMethod}`,
          redirect_uris: [redirect],
          token_endpoint_auth_method: authMethod,
          grant_types: ["authorization_code", "refresh_token"],
        }),
      });
      expect(reg.status).toBe(201);
      const client = await reg.json<{
        client_id: string;
        client_secret?: string;
      }>();
      const verifier = "k".repeat(48);
      const codeChallenge = btoa(
        String.fromCharCode(
          ...new Uint8Array(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(verifier),
            ),
          ),
        ),
      )
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");
      const page = await req(
        "/authorize?" +
          new URLSearchParams({
            client_id: client.client_id,
            redirect_uri: redirect,
            response_type: "code",
            scope: "poros:read offline_access",
            resource,
            state: "replay-check",
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
          }),
      );
      const handle = (await page.text()).match(
        /name="handle"\s+value="([^"]+)"/,
      )?.[1];
      const approved = await formPost(
        "/authorize",
        { handle: handle!, decision: "approve", credential: proof },
        { origin, cookie: page.headers.get("set-cookie")!.split(";")[0]! },
      );
      const callback = await expectCompletion(approved, await approved.text());
      const basic = client.client_secret
        ? "Basic " +
          btoa(
            `${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`,
          )
        : undefined;
      const code = callback.searchParams.get("code")!;
      // Concurrent authorization code exchange: at most one succeeds.
      const exchangeFields = {
        grant_type: "authorization_code",
        code,
        resource,
        redirect_uri: redirect,
        code_verifier: verifier,
        ...(basic ? {} : { client_id: client.client_id }),
      };
      const exchangeHeaders = basic ? { authorization: basic } : undefined;
      const [ex1, ex2] = await Promise.all([
        formPost("/oauth/token", exchangeFields, exchangeHeaders),
        formPost("/oauth/token", exchangeFields, exchangeHeaders),
      ]);
      const statuses = [ex1.status, ex2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 400]);
      const winner = ex1.status === 200 ? ex1 : ex2;
      const tokens = await winner.json<{
        access_token: string;
        refresh_token: string;
      }>();
      const failed = ex1.status === 400 ? ex1 : ex2;
      const failureLogs = logs.filter(
        (l) => l.requestId === failed.headers.get("x-request-id"),
      );
      expect(failureLogs).toMatchObject([
        { event: "mcp.oauth.error", status: 400 },
      ]);
      expect(failureLogs[0]).not.toHaveProperty("refreshTokenIssued");
      expect(failureLogs[0]).not.toHaveProperty("accessTokenExpiresIn");
      expect(failureLogs[0]).not.toHaveProperty("offlineAccessGranted");
      for (const secret of [
        code,
        verifier,
        "replay-check",
        basic,
        tokens.access_token,
        tokens.refresh_token,
      ]) {
        if (secret) expect(JSON.stringify(logs)).not.toContain(secret);
      }
      return { client, basic, tokens };
    }

    // --- 1. Confidential client: RT0 -> RT1 -> RT2, auth ordering, and multi-generation replay ---
    const conf = await authorizeClient("client_secret_basic");
    const otherPublic = await authorizeClient("none");
    const rt0 = conf.tokens.refresh_token;

    // RT0 -> RT1
    const r1Res = await formPost(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: rt0, resource },
      { authorization: conf.basic! },
    );
    expect(r1Res.status).toBe(200);
    const t1 = await r1Res.json<{
      access_token: string;
      refresh_token: string;
    }>();

    expect(
      logs.find((l) => l.requestId === r1Res.headers.get("x-request-id")),
    ).toMatchObject({
      event: "mcp.oauth.token.refreshed",
      oauthGrantType: "refresh_token",
      status: 200,
      refreshTokenIssued: true,
      accessTokenExpiresIn: 900,
      offlineAccessGranted: true,
    });
    // Unauthenticated replay attempts against RT0 (previous) MUST return 401/400 WITHOUT revoking RT1/AT1.
    const wrongSecret =
      "Basic " +
      btoa(`${encodeURIComponent(conf.client.client_id)}:wrong-secret`);
    const replayWrongSecret = await formPost(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: rt0, resource },
      { authorization: wrongSecret },
    );
    expect(replayWrongSecret.status).toBe(401);
    expect(await replayWrongSecret.json()).toEqual({ error: "invalid_client" });
    expect((await mcpCall(t1.access_token)).status).toBe(200);

    const replayMissingSecret = await formPost("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: rt0,
      client_id: conf.client.client_id,
      resource,
    });
    expect(replayMissingSecret.status).toBe(401);
    expect(await replayMissingSecret.json()).toEqual({
      error: "invalid_client",
    });
    expect((await mcpCall(t1.access_token)).status).toBe(200);

    const replayWrongClient = await formPost("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: rt0,
      client_id: otherPublic.client.client_id,
      resource,
    });
    expect(replayWrongClient.status).toBe(400);
    expect(await replayWrongClient.json()).toEqual({ error: "invalid_grant" });
    expect((await mcpCall(t1.access_token)).status).toBe(200);

    // RT1 -> RT2 (RT0 transitions from 'previous' to 'used' instead of being deleted).
    const r2Res = await formPost(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: t1.refresh_token,
        resource,
      },
      { authorization: conf.basic! },
    );
    expect(r2Res.status).toBe(200);
    const t2 = await r2Res.json<{
      access_token: string;
      refresh_token: string;
    }>();
    expect((await mcpCall(t2.access_token)).status).toBe(200);

    // Unauthenticated replay against RT0 (used) STILL returns 401 without revoking RT2/AT2.
    const usedWrongSecret = await formPost(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: rt0, resource },
      { authorization: wrongSecret },
    );
    expect(usedWrongSecret.status).toBe(401);
    expect((await mcpCall(t2.access_token)).status).toBe(200);

    // Authenticated owning-client replay of RT0 (used, 2 generations old) revokes BOTH SQLite and OAUTH_KV!
    const replayRt0 = await formPost(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: rt0, resource },
      { authorization: conf.basic! },
    );
    expect(replayRt0.status).toBe(400);
    expect(await replayRt0.json()).toEqual({ error: "invalid_grant" });
    expect((await mcpCall(t2.access_token)).status).toBe(401);
    const rt2AfterReplay = await formPost(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: t2.refresh_token,
        resource,
      },
      { authorization: conf.basic! },
    );
    expect(rt2AfterReplay.status).toBe(400);
    // Verify OAUTH_KV grant & access token were also revoked (not merely SQLite).
    const [uId, gId] = t2.refresh_token.split(":");
    expect(await envWithKey.OAUTH_KV!.get(`grant:${uId}:${gId}`)).toBeNull();

    // --- 2. Concurrent in-flight same-RT refresh does NOT revoke winner's AT1/RT1 ---
    const concurrentClient = await authorizeClient("none");
    const cRt0 = concurrentClient.tokens.refresh_token;
    const [cr1, cr2] = await Promise.all([
      formPost("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: cRt0,
        client_id: concurrentClient.client.client_id,
        resource,
      }),
      formPost("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: cRt0,
        client_id: concurrentClient.client.client_id,
        resource,
      }),
    ]);
    expect([cr1.status, cr2.status].sort((a, b) => a - b)).toEqual([200, 400]);
    const cWinner = cr1.status === 200 ? cr1 : cr2;
    const cNext = await cWinner.json<{
      access_token: string;
      refresh_token: string;
    }>();
    // Winner's AT1 and RT1 remain valid after in-flight collision.
    expect((await mcpCall(cNext.access_token)).status).toBe(200);
    const cR2 = await formPost("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: cNext.refresh_token,
      client_id: concurrentClient.client.client_id,
      resource,
    });
    expect(cR2.status).toBe(200);
    const cNext2 = await cR2.json<{
      access_token: string;
      refresh_token: string;
    }>();

    // Post-rotation replay of cRt0 AFTER rotation still revokes the entire family.
    const postRotationReplay = await formPost("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: cRt0,
      client_id: concurrentClient.client.client_id,
      resource,
    });
    expect(postRotationReplay.status).toBe(400);
    expect((await mcpCall(cNext2.access_token)).status).toBe(401);

    // --- 3. Verify complete /oauth/token structured logs & zero secret leakage ---
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.token.issued" &&
          l.oauthGrantType === "authorization_code",
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.token.refreshed" &&
          l.oauthGrantType === "refresh_token",
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.refresh_replay_revoked" &&
          l.oauthReason === "refresh_token_replayed",
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.refresh_concurrent_conflict" &&
          l.oauthReason === "refresh_token_concurrent_conflict",
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.error" &&
          l.status === 401 &&
          l.oauthCategory === "client-authentication",
      ),
    ).toBe(true);
    expect(logs.every((l) => Boolean(l.requestId))).toBe(true);
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(conf.client.client_secret!);
    expect(serializedLogs).not.toContain(rt0);
    expect(serializedLogs).not.toContain(await digest(rt0));
    expect(serializedLogs).not.toContain(await digest(t2.access_token));
    expect(serializedLogs).not.toContain(t2.access_token);
    expect(serializedLogs).not.toContain(proof);
  });
});
