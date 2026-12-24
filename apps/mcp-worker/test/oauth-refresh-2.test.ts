import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerLogEntry } from "../src/types.js";
import { digest } from "../src/oauth-provider.js";
import {
  authorizeRefreshClient,
  delegationEnv,
  refreshClient,
} from "./fixtures/oauth-refresh-fixtures.js";
import { proof, resource, bindings } from "./oauth-helpers.js";

describe("OAuth refresh and revocation (2)", () => {
  it("retains full refresh history, authenticates confidential clients before revoking, and tolerates in-flight concurrent refresh races", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const loggedApp = createMcpWorkerApp({
      logSink: (entry) => logs.push(entry),
    });
    const envWithKey = await delegationEnv(bindings);
    const api = refreshClient(loggedApp, envWithKey);
    const { formPost, mcpCall } = api;

    const conf = await authorizeRefreshClient(api, logs, "client_secret_basic");
    const otherPublic = await authorizeRefreshClient(api, logs, "none");
    const rt0 = conf.tokens.refresh_token;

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

    const usedWrongSecret = await formPost(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: rt0, resource },
      { authorization: wrongSecret },
    );
    expect(usedWrongSecret.status).toBe(401);
    expect((await mcpCall(t2.access_token)).status).toBe(200);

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
    const [uId, gId] = t2.refresh_token.split(":");
    expect(await envWithKey.OAUTH_KV!.get(`grant:${uId}:${gId}`)).toBeNull();

    const concurrentClient = await authorizeRefreshClient(api, logs, "none");
    const cRt0 = concurrentClient.tokens.refresh_token;
    const refreshBody = {
      grant_type: "refresh_token",
      refresh_token: cRt0,
      client_id: concurrentClient.client.client_id,
      resource,
    };
    const [cr1, cr2] = await Promise.all([
      formPost("/oauth/token", refreshBody),
      formPost("/oauth/token", refreshBody),
    ]);
    expect([cr1.status, cr2.status].sort((a, b) => a - b)).toEqual([200, 400]);
    const cWinner = cr1.status === 200 ? cr1 : cr2;
    const cNext = await cWinner.json<{
      access_token: string;
      refresh_token: string;
    }>();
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

    const postRotationReplay = await formPost("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: cRt0,
      client_id: concurrentClient.client.client_id,
      resource,
    });
    expect(postRotationReplay.status).toBe(400);
    expect((await mcpCall(cNext2.access_token)).status).toBe(401);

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
