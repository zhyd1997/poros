import { createExecutionContext } from "cloudflare:test";
import { expect } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";
import {
  app,
  caps,
  expectCompletion,
  origin,
  proof,
  redirect,
  resource,
} from "./oauth-helpers.js";

export async function pkce() {
  const verifier = "g".repeat(48);
  const challenge = btoa(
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
  return { verifier, challenge };
}

export async function withDelegationKeys(env: McpWorkerBindings) {
  const keys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in keys)) throw new Error("Expected key pair");
  env.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
    await crypto.subtle.exportKey("jwk", keys.privateKey),
  );
  return env;
}

export function searchableCaps() {
  return {
    ...caps,
    providers: [
      {
        id: "mock",
        category: "fixture",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: true,
        requiresConfig: false,
        fixture: true,
        quotaUnits: { search: 1 },
      },
    ],
  };
}

export function gatewayWithSearch(
  executeCount: { value: number },
  seenPaths: string[] = [],
) {
  const capabilities = searchableCaps();
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      seenPaths.push(`${req.method} ${path}`);
      const header = req.headers.get("authorization");
      if (path === "/health")
        return Response.json({
          status: "ok",
          apiVersion: "v1",
          contractVersion: "1.2.0",
        });
      if (
        header !== "Bearer " + proof &&
        !header?.startsWith("Poros-Delegation ")
      )
        return Response.json({ error: "unauthorized" }, { status: 401 });
      if (path === "/v1/capabilities") return Response.json(capabilities);
      if (path === "/v1/providers/mock/execute" && req.method === "POST") {
        executeCount.value += 1;
        return Response.json({
          requestId: `gw-exec-${executeCount.value}`,
          provider: "mock",
          operation: "search",
          data: {
            opportunities: [
              {
                title: "Synthetic Platform Engineer",
                language: "en",
                company: "Synthetic Labs",
                excerpt: "Remote TypeScript role.",
                locations: ["Remote"],
                remoteEligible: true,
                geoRestrictions: null,
                employmentTypes: ["full-time"],
                salary: null,
                requiredSkills: ["TypeScript"],
                publishedAt: "2026-12-05T12:00:00Z",
                updatedAt: null,
                applicationUrl: "https://jobs.example.com/1",
                visaSponsorship: null,
                timezones: ["UTC"],
                workingHourOverlap: null,
                seniority: "senior",
                fieldStates: { remoteEligible: "confirmed" },
                sources: [
                  {
                    provider: "mock",
                    url: "https://jobs.example.com/1",
                    postingId: "1",
                    retrievedAt: "2026-12-06T00:00:00Z",
                    evidence: [
                      {
                        field: "remoteEligible",
                        excerpt: "Remote",
                        status: "confirmed",
                      },
                    ],
                  },
                ],
              },
            ],
            nextCursor: null,
            errors: [],
            usage: {
              requests: 1,
              retries: 0,
              modelInvocations: 0,
              inputTokens: null,
              outputTokens: null,
              reportedCost: { amount: 0.01, currency: "USD" },
              estimatedCost: null,
            },
          },
          metadata: { durationMs: 10, quotaUnits: 1 },
        });
      }
      return new Response("Not found", { status: 404 });
    },
  };
}

export async function registerAndAuthorize(
  env: McpWorkerBindings,
  scope: string,
  logs?: McpWorkerLogEntry[],
  exchangeScope?: string,
) {
  const localApp = createMcpWorkerApp(
    logs ? { logSink: (entry) => logs.push(entry) } : undefined,
  );
  const request = (path: string, init?: RequestInit) =>
    localApp.request(origin + path, init, env, createExecutionContext());
  const form = (
    path: string,
    fields: Record<string, string>,
    headers?: Record<string, string>,
  ) =>
    request(path, {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: headers ?? {},
    });

  const reg = await request("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini Compatibility Fixture",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    }),
  });
  expect(reg.status).toBe(201);
  const client = (await reg.json<{ client_id: string }>()).client_id;
  const { verifier, challenge } = await pkce();
  const page = await request(
    "/authorize?" +
      new URLSearchParams({
        client_id: client,
        redirect_uri: redirect,
        response_type: "code",
        scope,
        resource,
        state: "gemini-sim",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }),
  );
  const html = await page.text();
  const handle = html.match(/name="handle"\s+value="([^"]+)"/)?.[1];
  expect(handle).toBeTruthy();
  const approved = await form(
    "/authorize",
    { handle: handle!, decision: "approve", credential: proof },
    {
      origin,
      cookie: page.headers.get("set-cookie")!.split(";")[0]!,
    },
  );
  const approvedHtml = await approved.text();
  const callback = await expectCompletion(approved, approvedHtml);
  const tokens = await (
    await form("/oauth/token", {
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      client_id: client,
      resource,
      redirect_uri: redirect,
      code_verifier: verifier,
      ...(exchangeScope ? { scope: exchangeScope } : {}),
    })
  ).json<{
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  }>();
  return { request, form, client, html, tokens, scope };
}

export async function rpc(
  env: McpWorkerBindings,
  token: string,
  method: string,
  params: object,
) {
  return app.request(
    resource,
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    env,
    createExecutionContext(),
  );
}
