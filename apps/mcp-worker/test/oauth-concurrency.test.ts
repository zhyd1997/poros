import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";
import { coordinator, digest } from "../src/oauth-provider.js";
import {
  origin,
  redirect,
  resource,
  proof,
  bindings,
  expectCompletion,
} from "./oauth-helpers.js";

describe("OAuth durable object concurrency", () => {
  it("serializes same-family DO mutations without blocking unrelated reads/refreshes and separates OAuth storage 503 vs delegation 401 logs", async () => {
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

    // Setup two independent public clients / token families.
    const setupFamily = async (name: string) => {
      const reg = await loggedApp.request(
        origin + "/oauth/register",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.30",
          },
          body: JSON.stringify({
            client_name: name,
            redirect_uris: [redirect],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
          }),
        },
        envWithKey,
        createExecutionContext(),
      );
      const { client_id: clientId } = await reg.json<{ client_id: string }>();
      const verifier = "b".repeat(48);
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
      const page = await loggedApp.request(
        origin +
          "/authorize?" +
          new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirect,
            response_type: "code",
            scope: "poros:read offline_access",
            resource,
            state: name,
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
          }),
        undefined,
        envWithKey,
        createExecutionContext(),
      );
      const handle = (await page.text()).match(
        /name="handle"\s+value="([^"]+)"/,
      )?.[1];
      const approved = await loggedApp.request(
        origin + "/authorize",
        {
          method: "POST",
          headers: {
            origin,
            cookie: page.headers.get("set-cookie")!.split(";")[0]!,
          },
          body: new URLSearchParams({
            handle: handle!,
            decision: "approve",
            credential: proof,
          }),
        },
        envWithKey,
        createExecutionContext(),
      );
      const callback = await expectCompletion(approved, await approved.text());
      const tokRes = await loggedApp.request(
        origin + "/oauth/token",
        {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: callback.searchParams.get("code")!,
            client_id: clientId,
            resource,
            redirect_uri: redirect,
            code_verifier: verifier,
          }),
        },
        envWithKey,
        createExecutionContext(),
      );
      expect(tokRes.status).toBe(200);
      const tokens = await tokRes.json<{
        access_token: string;
        refresh_token: string;
      }>();
      return { clientId, tokens };
    };

    const famA = await setupFamily("Barrier-A");
    const famB = await setupFamily("Barrier-B");

    // Advance famA once so famA has RT0 (previous) and RT1 (refresh).
    const a1Res = await loggedApp.request(
      origin + "/oauth/token",
      {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: famA.tokens.refresh_token,
          client_id: famA.clientId,
          resource,
        }),
      },
      envWithKey,
      createExecutionContext(),
    );
    expect(a1Res.status).toBe(200);
    const a1 = await a1Res.json<{
      access_token: string;
      refresh_token: string;
    }>();
    const famBAtDigest = await digest(famB.tokens.access_token);

    // Deterministic barrier inside OAuthState DO: pause famA's RT1 -> RT2 mid-KV put,
    // verify unrelated active() + famB refresh complete immediately, queued Replay(RT0) revokes AT2,
    // and KV failure releases the lock cleanly.
    const store = coordinator(envWithKey);
    const barrierResult = await runInDurableObject(store, async (instance) => {
      const doEnv = (instance as unknown as { env: McpWorkerBindings }).env;
      const realKv = doEnv.OAUTH_KV!;
      const [famAUserId, famAGrantId] = a1.refresh_token.split(":");
      const famAGrantKey = `grant:${famAUserId}:${famAGrantId}`;
      let pauseFirstGrantPut = true;
      let throwNextGrantPut = false;
      let entered!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        entered = r;
      });
      let release!: () => void;
      const releasePromise = new Promise<void>((r) => {
        release = r;
      });
      doEnv.OAUTH_KV = new Proxy(realKv, {
        get(target, prop, receiver) {
          if (prop === "put") {
            return async (
              key: string,
              value: string,
              opts?: KVNamespacePutOptions,
            ) => {
              if (throwNextGrantPut && key.startsWith("grant:")) {
                throwNextGrantPut = false;
                throw new Error("synthetic KV write failure");
              }
              if (pauseFirstGrantPut && key === famAGrantKey) {
                pauseFirstGrantPut = false;
                entered();
                await releasePromise;
              }
              return target.put(key, value, opts);
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });

      try {
        const refreshA = instance.exchange(
          new Request(origin + "/oauth/token", {
            method: "POST",
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: a1.refresh_token,
              client_id: famA.clientId,
              resource,
            }),
          }),
        );
        await enteredPromise;

        // While famA holds its family lock across KV I/O:
        // 1. Unrelated read-only active() succeeds immediately.
        const bActiveDuringLock = instance.active(famBAtDigest);
        // 2. Unrelated famB refresh succeeds immediately without blocking on famA.
        const refreshB = await instance.exchange(
          new Request(origin + "/oauth/token", {
            method: "POST",
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: famB.tokens.refresh_token,
              client_id: famB.clientId,
              resource,
            }),
          }),
        );
        // 3. Queue Replay(RT0) on famA behind the in-flight RT1 -> RT2 refresh.
        const replayA = instance.exchange(
          new Request(origin + "/oauth/token", {
            method: "POST",
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: famA.tokens.refresh_token,
              client_id: famA.clientId,
              resource,
            }),
          }),
        );

        release();
        const [resA, resReplayA] = await Promise.all([refreshA, replayA]);
        const a2 = await resA.json<{
          access_token: string;
          refresh_token: string;
        }>();
        const a2ActiveAfterQueuedReplay = instance.active(
          await digest(a2.access_token),
        );

        // 4. Fault injection: KV throw releases lock map cleanly.
        const bNext = await refreshB.json<{ refresh_token: string }>();
        throwNextGrantPut = true;
        let kvFailed = false;
        try {
          await instance.exchange(
            new Request(origin + "/oauth/token", {
              method: "POST",
              body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: bNext.refresh_token,
                client_id: famB.clientId,
                resource,
              }),
            }),
          );
        } catch {
          kvFailed = true;
        }
        const locksSizeAfterThrow = (
          instance as unknown as { locks: Map<string, Promise<void>> }
        ).locks.size;

        return {
          bActiveDuringLock,
          refreshBStatus: refreshB.status,
          resAStatus: resA.status,
          resReplayAStatus: resReplayA.status,
          a2ActiveAfterQueuedReplay,
          kvFailed,
          locksSizeAfterThrow,
        };
      } finally {
        doEnv.OAUTH_KV = realKv;
      }
    });

    expect(barrierResult).toEqual({
      bActiveDuringLock: true,
      refreshBStatus: 200,
      resAStatus: 200,
      resReplayAStatus: 400,
      a2ActiveAfterQueuedReplay: false,
      kvFailed: true,
      locksSizeAfterThrow: 0,
    });

    // Separate OAuth storage 503 vs Gateway delegation 401 attribution on /mcp.
    const brokenOAuthStateEnv: McpWorkerBindings = {
      ...envWithKey,
      OAUTH_STATE: {
        getByName: () => ({
          active: async () => {
            throw new Error("DO unavailable");
          },
          exchangeWithTelemetry: async () => {
            throw new Error("DO unavailable");
          },
        }),
      } as unknown as McpWorkerBindings["OAUTH_STATE"],
    };
    const storage503 = await loggedApp.request(
      origin + "/mcp",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + famB.tokens.access_token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      },
      brokenOAuthStateEnv,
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
      brokenOAuthStateEnv,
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

    // Gateway delegation 401 logs mcp.oauth.delegation_rejected (distinct from OAuth AT 401).
    const rejectingGatewayEnv: McpWorkerBindings = {
      ...envWithKey,
      GATEWAY: {
        async fetch(input, init) {
          const req = new Request(input, init);
          if (new URL(req.url).pathname === "/health") {
            return Response.json({
              status: "ok",
              apiVersion: "v1",
              contractVersion: "1.2.0",
            });
          }
          return Response.json(
            { error: { code: "AUTHENTICATION_FAILED", message: "bad sig" } },
            { status: 401 },
          );
        },
      },
    };
    const delegation401 = await loggedApp.request(
      origin + "/mcp",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + famB.tokens.access_token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      },
      rejectingGatewayEnv,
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
