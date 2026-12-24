import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerLogEntry } from "../src/types.js";
import {
  brokenOAuthStateEnv,
  delegationEnv,
  mcpCallInit,
  refreshFamily,
  rejectingGatewayEnv,
  runFamilyLockBarrier,
  setupTokenFamily,
} from "./fixtures/oauth-concurrency-fixtures.js";
import { origin, bindings } from "./oauth-helpers.js";

describe("OAuth durable object concurrency", () => {
  it("serializes same-family DO mutations without blocking unrelated reads/refreshes and separates OAuth storage 503 vs delegation 401 logs", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const loggedApp = createMcpWorkerApp({
      logSink: (entry) => logs.push(entry),
    });
    const envWithKey = await delegationEnv(bindings);
    const famA = await setupTokenFamily(loggedApp, envWithKey, "Barrier-A");
    const famB = await setupTokenFamily(loggedApp, envWithKey, "Barrier-B");

    const a1Res = await refreshFamily(loggedApp, envWithKey, famA);
    expect(a1Res.status).toBe(200);
    const a1 = await a1Res.json<{
      access_token: string;
      refresh_token: string;
    }>();

    const barrierResult = await runFamilyLockBarrier(
      envWithKey,
      famA,
      famB,
      a1,
    );
    expect(barrierResult).toEqual({
      bActiveDuringLock: true,
      refreshBStatus: 200,
      resAStatus: 200,
      resReplayAStatus: 400,
      a2ActiveAfterQueuedReplay: false,
      kvFailed: true,
      locksSizeAfterThrow: 0,
    });

    const broken = brokenOAuthStateEnv(envWithKey);
    const storage503 = await loggedApp.request(
      origin + "/mcp",
      mcpCallInit(famB.tokens.access_token),
      broken,
      createExecutionContext(),
    );
    expect(storage503.status).toBe(503);
    expect(
      ((await storage503.json()) as { error: { code: string } }).error.code,
    ).toBe("SERVICE_UNAVAILABLE");
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.storage_unavailable" &&
          l.failureKind === "oauth_storage_unavailable",
      ),
    ).toBe(true);

    const tokenEndpoint503 = await loggedApp.request(
      origin + "/oauth/token",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&refresh_token=x&client_id=c",
      },
      broken,
      createExecutionContext(),
    );
    expect(tokenEndpoint503.status).toBe(503);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.unavailable" &&
          l.route === "/oauth/token" &&
          l.status === 503,
      ),
    ).toBe(true);

    const delegation401 = await loggedApp.request(
      origin + "/mcp",
      mcpCallInit(famB.tokens.access_token),
      rejectingGatewayEnv(envWithKey),
      createExecutionContext(),
    );
    expect(delegation401.status).toBe(401);
    expect(delegation401.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search", error="invalid_token"`,
    );
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.delegation_rejected" &&
          l.oauthCategory === "gateway-delegation",
      ),
    ).toBe(true);
  });
});
