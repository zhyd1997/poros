import { createExecutionContext, env } from "cloudflare:test";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";

const ORIGIN = "https://poros.example";
const REDIRECT = "https://client.example/oauth/callback";
const RESOURCE = `${ORIGIN}/mcp`;
const PROOF = "pgw_persistence_principal_proof_0123456789abcdef";

const GATEWAY_CAPS: CapabilitiesResponse = {
  apiVersion: "v1",
  contractVersion: "1.2.0",
  principalId: "persistent-user",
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
  limits: {
    maxRequestBodyBytes: 65536,
    maxResponseBodyBytes: 2097152,
    maxPageSize: 100,
    maxTimeoutMs: 8000,
  },
};

function createAllowAllLimiter() {
  return {
    async limit() {
      return { success: true };
    },
  };
}

function parseWwwAuthenticate(header: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const match of header.matchAll(/([a-z_]+)="([^"]*)"/gi)) {
    params[match[1]!] = match[2]!;
  }
  return params;
}

function extractCallbackUrl(html: string): URL {
  const href = html.match(/<a[^>]*\shref="([^"]*)"/)?.[1];
  if (!href) throw new Error("Missing completion callback link");
  return new URL(
    href
      .replaceAll("&amp;", "&")
      .replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">"),
  );
}

async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function createPersistenceHarness() {
  let clockMs = Date.now();
  const logs: McpWorkerLogEntry[] = [];
  let executeCalls = 0;

  const keys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in keys)) throw new Error("Expected key pair");
  const privateJwk = JSON.stringify(
    await crypto.subtle.exportKey("jwk", keys.privateKey),
  );

  const app = createMcpWorkerApp({
    now: () => new Date(clockMs),
    logSink: (entry) => logs.push(entry),
  });

  const bindings: McpWorkerBindings = {
    ...env,
    MCP_AUTH_MODE: "oauth",
    MCP_OAUTH_ISSUER: ORIGIN,
    MCP_GATEWAY_TRANSPORT: "service-binding",
    MCP_DELEGATION_KID: "fixture",
    MCP_DELEGATION_AUDIENCE: "local-gateway",
    MCP_DELEGATION_PRIVATE_JWK: privateJwk,
    RL_MCP_PREAUTH: createAllowAllLimiter(),
    RL_MCP_UNAUTHENTICATED: createAllowAllLimiter(),
    RL_MCP_PRINCIPAL: createAllowAllLimiter(),
    GATEWAY: {
      async fetch(input, init) {
        const req = new Request(input, init);
        const path = new URL(req.url).pathname;
        if (path === "/health") {
          return Response.json({
            status: "ok",
            apiVersion: "v1",
            contractVersion: "1.2.0",
          });
        }
        const auth = req.headers.get("authorization") ?? "";
        if (
          auth !== `Bearer ${PROOF}` &&
          !auth.startsWith("Poros-Delegation ")
        ) {
          return Response.json(
            { error: { code: "AUTHENTICATION_FAILED" } },
            { status: 401 },
          );
        }
        if (path === "/v1/capabilities") {
          return Response.json(GATEWAY_CAPS);
        }
        if (path === "/v1/providers/mock/execute" && req.method === "POST") {
          executeCalls += 1;
          return Response.json({
            requestId: `gw-persist-exec-${executeCalls}`,
            provider: "mock",
            operation: "search",
            data: {
              opportunities: [
                {
                  title: "Synthetic Staff Distributed Systems Engineer",
                  language: "en",
                  company: "Poros Persistence Test",
                  excerpt: "Remote TypeScript and Cloudflare Workers role.",
                  locations: ["Remote"],
                  remoteEligible: true,
                  geoRestrictions: null,
                  employmentTypes: ["full-time"],
                  salary: null,
                  requiredSkills: ["TypeScript"],
                  publishedAt: "2026-12-18T00:00:00Z",
                  updatedAt: null,
                  applicationUrl: `https://jobs.example/persist/${executeCalls}`,
                  visaSponsorship: null,
                  timezones: ["UTC+0"],
                  workingHourOverlap: null,
                  seniority: "staff",
                  fieldStates: {
                    remoteEligible: "confirmed",
                    candidateClassification: "confirmed",
                  },
                  sources: [
                    {
                      provider: "mock",
                      url: `https://jobs.example/persist/${executeCalls}`,
                      postingId: `mock-persist-${executeCalls}`,
                      retrievedAt: "2026-12-18T00:00:00Z",
                      evidence: [],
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
                reportedCost: null,
                estimatedCost: null,
              },
            },
            metadata: { durationMs: 6, quotaUnits: 1 },
          });
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    },
  };

  const request = (urlOrPath: string, init?: RequestInit) => {
    const target = urlOrPath.startsWith("http")
      ? urlOrPath
      : `${ORIGIN}${urlOrPath}`;
    return app.request(target, init, bindings, createExecutionContext());
  };

  return {
    request,
    logs,
    getExecuteCalls: () => executeCalls,
    setClockMs: (nextMs: number) => {
      clockMs = nextMs;
    },
    advanceSeconds: (seconds: number) => {
      clockMs += seconds * 1000;
    },
  };
}

async function parseMcpRpcResult(response: Response) {
  const raw = await response.text();
  const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice(6) : raw) as {
    result: {
      isError?: boolean;
      content: { type: string; text: string }[];
      structuredContent?: Record<string, unknown>;
    };
  };
}

describe("OAuth connection persistence across access token expiration (simulated standards-following MCP client)", () => {
  it("completes full discovery -> DCR -> PKCE consent -> token exchange -> MCP calls -> expiry -> automatic refresh -> resumed MCP calls and preserves replay revocation", async () => {
    const harness = await createPersistenceHarness();

    // 1. Request protected MCP endpoint without credentials
    const initialChallengeRes = await harness.request("/mcp", {
      method: "POST",
    });
    expect(initialChallengeRes.status).toBe(401);

    // 2. Read WWW-Authenticate challenge
    const wwwAuth = initialChallengeRes.headers.get("www-authenticate") ?? "";
    const challengeParams = parseWwwAuthenticate(wwwAuth);
    expect(challengeParams.resource_metadata).toBe(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(challengeParams.scope).toBe(
      "poros:read poros:search offline_access",
    );
    expect(challengeParams.error).toBeUndefined();

    // 3. Discover protected-resource metadata (RFC 9728)
    const prmRes = await harness.request(challengeParams.resource_metadata!);
    expect(prmRes.status).toBe(200);
    const prm = await prmRes.json<{
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
      bearer_methods_supported: string[];
    }>();
    expect(prm).toEqual({
      resource: RESOURCE,
      authorization_servers: [ORIGIN],
      scopes_supported: ["poros:read", "poros:search"],
      bearer_methods_supported: ["header"],
    });

    // 4. Discover authorization-server metadata (RFC 8414)
    const asIssuer = prm.authorization_servers[0]!;
    const asRes = await harness.request(
      `${asIssuer}/.well-known/oauth-authorization-server`,
    );
    expect(asRes.status).toBe(200);
    const asMeta = await asRes.json<{
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      code_challenge_methods_supported: string[];
      scopes_supported: string[];
    }>();
    expect(asMeta.issuer).toBe(ORIGIN);
    expect(asMeta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asMeta.scopes_supported).toEqual([
      "poros:read",
      "poros:search",
      "offline_access",
    ]);

    // 5. Register client via DCR
    const regRes = await harness.request(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Persistent MCP Client",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = await regRes.json<{ client_id: string }>();

    // 6. Request the exact scopes discovered from the WWW-Authenticate challenge with PKCE S256
    const verifier = "p".repeat(64);
    const codeChallenge = await pkceS256(verifier);
    const authUrl = `${asMeta.authorization_endpoint}?${new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT,
      response_type: "code",
      scope: challengeParams.scope!,
      resource: prm.resource,
      state: "persist-state-1",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    })}`;

    // 7. Complete explicit consent
    const consentRes = await harness.request(authUrl);
    expect(consentRes.status).toBe(200);
    const consentHtml = await consentRes.text();
    expect(consentHtml).toContain("Discover Poros tools");
    expect(consentHtml).toContain("Search job opportunities");
    expect(consentHtml).toContain("Maintain connection");
    expect(consentHtml).toContain("revoke this authorization");
    const handle = consentHtml.match(/name="handle"\s+value="([^"]+)"/)?.[1];
    expect(handle).toBeTruthy();

    const approvedRes = await harness.request(asMeta.authorization_endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
        cookie: consentRes.headers.get("set-cookie")!.split(";")[0]!,
      },
      body: new URLSearchParams({
        decision: "approve",
        handle: handle!,
        credential: PROOF,
      }),
    });
    expect(approvedRes.status).toBe(200);
    const callbackUrl = extractCallbackUrl(await approvedRes.text());
    const authCode = callbackUrl.searchParams.get("code")!;
    expect(authCode).toBeTruthy();
    expect(callbackUrl.searchParams.get("state")).toBe("persist-state-1");

    // 8-9. Exchange authorization code for access token + refresh token
    const tokenRes = await harness.request(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: clientId,
        redirect_uri: REDIRECT,
        resource: prm.resource,
        code_verifier: verifier,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const initialTokens = await tokenRes.json<{
      access_token: string;
      refresh_token?: string;
      expires_in: number;
      scope: string;
    }>();
    expect(initialTokens.access_token).toBeTruthy();
    expect(initialTokens.refresh_token).toBeTruthy();
    expect(initialTokens.expires_in).toBe(900);
    expect(initialTokens.scope.split(" ").sort()).toEqual([
      "offline_access",
      "poros:read",
      "poros:search",
    ]);

    const issuedEvent = harness.logs.find(
      (entry) => entry.event === "mcp.oauth.token.issued",
    );
    expect(issuedEvent).toMatchObject({
      event: "mcp.oauth.token.issued",
      status: 200,
      oauthGrantType: "authorization_code",
      refreshTokenIssued: true,
      accessTokenExpiresIn: 900,
      offlineAccessGranted: true,
    });

    // 10. Call authenticated MCP operations with the initial access token
    const callMcp = (
      accessToken: string,
      id: number,
      method: string,
      params: Record<string, unknown>,
    ) =>
      harness.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });

    const capRes1 = await callMcp(initialTokens.access_token, 1, "tools/call", {
      name: "poros_get_capabilities",
      arguments: {},
    });
    expect(capRes1.status).toBe(200);
    const capPayload1 = await parseMcpRpcResult(capRes1);
    expect(capPayload1.result.structuredContent?.authentication).toMatchObject({
      required: true,
      scheme: "oauth",
      oauthSupported: true,
    });

    const searchRes1 = await callMcp(
      initialTokens.access_token,
      2,
      "tools/call",
      {
        name: "poros_search",
        arguments: { query: "Distributed Systems", providers: ["mock"] },
      },
    );
    expect(searchRes1.status).toBe(200);
    expect(harness.getExecuteCalls()).toBe(1);

    // 11. Advance deterministic clock beyond the 900s access token expiry
    harness.advanceSeconds(initialTokens.expires_in + 10);

    const expiredCall = await callMcp(
      initialTokens.access_token,
      3,
      "tools/call",
      { name: "poros_get_capabilities", arguments: {} },
    );
    expect(expiredCall.status).toBe(401);
    expect(expiredCall.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
    expect(
      harness.logs.some(
        (entry) =>
          entry.event === "mcp.oauth.unauthorized" &&
          entry.oauthReason === "token_expired",
      ),
    ).toBe(true);

    // 12. Refresh the access token automatically (covers observed Gemini refresh flow)
    const refreshRes = await harness.request(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: initialTokens.refresh_token!,
        client_id: clientId,
        resource: prm.resource,
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshedTokens = await refreshRes.json<{
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope: string;
    }>();
    expect(refreshedTokens.access_token).toBeTruthy();
    expect(refreshedTokens.access_token).not.toBe(initialTokens.access_token);
    expect(refreshedTokens.refresh_token).toBeTruthy();
    expect(refreshedTokens.refresh_token).not.toBe(initialTokens.refresh_token);
    expect(refreshedTokens.expires_in).toBe(900);

    const refreshedEvent = harness.logs.find(
      (entry) => entry.event === "mcp.oauth.token.refreshed",
    );
    expect(refreshedEvent).toMatchObject({
      event: "mcp.oauth.token.refreshed",
      status: 200,
      oauthGrantType: "refresh_token",
      refreshTokenIssued: true,
      accessTokenExpiresIn: 900,
      offlineAccessGranted: true,
    });

    // Align the injected clock to the DO's wall-clock token minting epoch so the
    // freshly minted access token is evaluated within its new 900s validity window.
    harness.setClockMs(Date.now());

    // 13. Call authenticated MCP operations again without manual consent
    const searchRes2 = await callMcp(
      refreshedTokens.access_token,
      4,
      "tools/call",
      {
        name: "poros_search",
        arguments: { query: "Distributed Systems", providers: ["mock"] },
      },
    );
    expect(searchRes2.status).toBe(200);
    expect(harness.getExecuteCalls()).toBe(2);

    // 14. Refresh token rotation & replay protection remain intact
    const replayRes = await harness.request(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: initialTokens.refresh_token!,
        client_id: clientId,
        resource: prm.resource,
      }),
    });
    expect(replayRes.status).toBe(400);
    expect(await replayRes.json()).toEqual({ error: "invalid_grant" });
    expect(
      harness.logs.some(
        (entry) => entry.event === "mcp.oauth.refresh_replay_revoked",
      ),
    ).toBe(true);

    // After replay revocation, the rotated access token and refresh token are both invalidated
    const revokedAccessRes = await callMcp(
      refreshedTokens.access_token,
      5,
      "tools/call",
      { name: "poros_get_capabilities", arguments: {} },
    );
    expect(revokedAccessRes.status).toBe(401);

    const revokedRefreshRes = await harness.request(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshedTokens.refresh_token,
        client_id: clientId,
        resource: prm.resource,
      }),
    });
    expect(revokedRefreshRes.status).toBe(400);

    // 15. Verify sensitive credentials never appear in any captured logs
    const serialized = JSON.stringify(harness.logs);
    for (const secret of [
      PROOF,
      verifier,
      authCode,
      initialTokens.access_token,
      initialTokens.refresh_token!,
      refreshedTokens.access_token,
      refreshedTokens.refresh_token,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("keeps access-token-only clients (omitting offline_access) working until expiry without issuing a refresh token", async () => {
    const harness = await createPersistenceHarness();
    const regRes = await harness.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Access Token Only Client",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = await regRes.json<{ client_id: string }>();

    const verifier = "a".repeat(64);
    const codeChallenge = await pkceS256(verifier);

    // Invalid resource indicator is rejected during authorization
    const badResourceRes = await harness.request(
      `/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT,
        response_type: "code",
        scope: "poros:read poros:search",
        resource: "https://evil.example/mcp",
        state: "bad-res",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      })}`,
    );
    expect(badResourceRes.status).toBe(303);
    expect(
      new URL(badResourceRes.headers.get("location")!).searchParams.get(
        "error",
      ),
    ).toBe("invalid_target");

    // Valid access-token-only request (no offline_access)
    const consentRes = await harness.request(
      `/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT,
        response_type: "code",
        scope: "poros:read poros:search",
        resource: RESOURCE,
        state: "access-only",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      })}`,
    );
    expect(consentRes.status).toBe(200);
    const consentHtml = await consentRes.text();
    expect(consentHtml).not.toContain("offline_access");
    const handle = consentHtml.match(/name="handle"\s+value="([^"]+)"/)?.[1];

    const approved = await harness.request("/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
        cookie: consentRes.headers.get("set-cookie")!.split(";")[0]!,
      },
      body: new URLSearchParams({
        decision: "approve",
        handle: handle!,
        credential: PROOF,
      }),
    });
    const callback = extractCallbackUrl(await approved.text());
    const tokenRes = await harness.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code")!,
        client_id: clientId,
        redirect_uri: REDIRECT,
        resource: RESOURCE,
        code_verifier: verifier,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json<{
      access_token: string;
      refresh_token?: string;
      expires_in: number;
    }>();
    expect(tokens.refresh_token).toBeUndefined();
    expect(tokens.expires_in).toBe(900);

    expect(
      harness.logs.find((entry) => entry.event === "mcp.oauth.token.issued"),
    ).toMatchObject({
      event: "mcp.oauth.token.issued",
      status: 200,
      oauthGrantType: "authorization_code",
      refreshTokenIssued: false,
      accessTokenExpiresIn: 900,
      offlineAccessGranted: false,
    });

    // Authorized search works while access token is valid
    const searchOk = await harness.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "poros_search",
          arguments: { query: "Backend", providers: ["mock"] },
        },
      }),
    });
    expect(searchOk.status).toBe(200);
    expect(harness.getExecuteCalls()).toBe(1);

    // After 900s expiry, token fails cleanly with 401 and advertises offline_access for one-time reauthorization
    harness.advanceSeconds(tokens.expires_in + 10);
    const expired = await harness.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "poros_get_capabilities", arguments: {} },
      }),
    });
    expect(expired.status).toBe(401);
    expect(expired.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search offline_access", error="invalid_token"`,
    );
  });
});
