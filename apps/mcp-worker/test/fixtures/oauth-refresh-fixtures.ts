import { createExecutionContext } from "cloudflare:test";
import { expect } from "vitest";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../../src/types.js";
import {
  expectCompletion,
  origin,
  proof,
  redirect,
  resource,
} from "../oauth-helpers.js";
import { delegationEnv } from "./oauth-concurrency-fixtures.js";

export { delegationEnv };

export function refreshClient(
  app: {
    request(
      input: string,
      init?: RequestInit,
      env?: McpWorkerBindings,
      executionCtx?: ExecutionContext,
    ): Response | Promise<Response>;
  },
  env: McpWorkerBindings,
) {
  const req = (path: string, init?: RequestInit) =>
    Promise.resolve(
      app.request(origin + path, init, env, createExecutionContext()),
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
  return { req, formPost, mcpCall };
}

export async function authorizeRefreshClient(
  clientApi: ReturnType<typeof refreshClient>,
  logs: McpWorkerLogEntry[],
  authMethod: "client_secret_basic" | "none",
) {
  const { req, formPost } = clientApi;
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
  expect([ex1.status, ex2.status].sort((a, b) => a - b)).toEqual([200, 400]);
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
