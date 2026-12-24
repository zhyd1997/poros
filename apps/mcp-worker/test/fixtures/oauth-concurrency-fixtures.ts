import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import type { McpWorkerBindings } from "../../src/types.js";
import { coordinator, digest } from "../../src/oauth-provider.js";
import {
  expectCompletion,
  origin,
  proof,
  redirect,
  resource,
} from "../oauth-helpers.js";

export async function delegationEnv(
  base: McpWorkerBindings,
): Promise<McpWorkerBindings> {
  const keys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in keys)) throw new Error("Expected key pair");
  return {
    ...base,
    MCP_DELEGATION_PRIVATE_JWK: JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    ),
  };
}

export type WorkerRequester = {
  request(
    input: string,
    init?: RequestInit,
    env?: McpWorkerBindings,
    executionCtx?: ExecutionContext,
  ): Response | Promise<Response>;
};

export async function setupTokenFamily(
  app: WorkerRequester,
  env: McpWorkerBindings,
  name: string,
) {
  const request = (
    input: string,
    init: RequestInit | undefined,
    requestEnv: McpWorkerBindings,
    ctx: ExecutionContext,
  ) => Promise.resolve(app.request(input, init, requestEnv, ctx));
  const reg = await request(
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
    env,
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
  const page = await request(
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
    env,
    createExecutionContext(),
  );
  const handle = (await page.text()).match(
    /name="handle"\s+value="([^"]+)"/,
  )?.[1];
  const approved = await request(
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
    env,
    createExecutionContext(),
  );
  const callback = await expectCompletion(approved, await approved.text());
  const tokRes = await request(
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
    env,
    createExecutionContext(),
  );
  expect(tokRes.status).toBe(200);
  const tokens = await tokRes.json<{
    access_token: string;
    refresh_token: string;
  }>();
  return { clientId, tokens };
}

export async function refreshFamily(
  app: WorkerRequester,
  env: McpWorkerBindings,
  family: { clientId: string; tokens: { refresh_token: string } },
) {
  return app.request(
    origin + "/oauth/token",
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: family.tokens.refresh_token,
        client_id: family.clientId,
        resource,
      }),
    },
    env,
    createExecutionContext(),
  );
}

export async function runFamilyLockBarrier(
  env: McpWorkerBindings,
  famA: { clientId: string; tokens: { refresh_token: string } },
  famB: {
    clientId: string;
    tokens: { access_token: string; refresh_token: string };
  },
  a1: { refresh_token: string },
) {
  const store = coordinator(env);
  const famBAtDigest = await digest(famB.tokens.access_token);
  return runInDurableObject(store, async (instance) => {
    const doEnv = (instance as unknown as { env: McpWorkerBindings }).env;
    const realKv = doEnv.OAUTH_KV!;
    const [famAUserId, famAGrantId] = a1.refresh_token.split(":");
    const famAGrantKey = `grant:${famAUserId}:${famAGrantId}`;
    let pauseFirstGrantPut = true;
    let throwNextGrantPut = false;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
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
      const bActiveDuringLock = instance.active(famBAtDigest);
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
}

export function brokenOAuthStateEnv(env: McpWorkerBindings): McpWorkerBindings {
  return {
    ...env,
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
}

export function rejectingGatewayEnv(env: McpWorkerBindings): McpWorkerBindings {
  return {
    ...env,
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
}

export function mcpCallInit(accessToken: string): RequestInit {
  return {
    method: "POST",
    headers: {
      authorization: "Bearer " + accessToken,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  };
}
