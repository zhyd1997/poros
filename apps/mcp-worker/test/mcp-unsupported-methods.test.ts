import { createExecutionContext, env } from "cloudflare:test";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import { digest } from "../src/oauth-provider.js";
import type {
  McpAuthMode,
  McpWorkerBindings,
  McpWorkerLogEntry,
} from "../src/types.js";

const ORIGIN = "https://poros.example";
const REDIRECT = "https://agent.example/callback";
const RESOURCE = `${ORIGIN}/mcp`;
const PROOF = "pgw_unsupported_methods_principal_proof_0123456789";

const TEST_CAPS: CapabilitiesResponse = {
  apiVersion: "v1",
  contractVersion: "1.2.0",
  principalId: "test-principal",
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

function createMemoryLimiter(limit: number) {
  const buckets = new Map<string, number>();
  return {
    async limit({ key }: { key: string }) {
      const next = (buckets.get(key) ?? 0) + 1;
      buckets.set(key, next);
      return { success: next <= limit };
    },
  };
}

function createInstrumentedGateway() {
  const counters = {
    health: 0,
    capabilities: 0,
    execute: 0,
    totalServiceBindingCalls: 0,
  };
  const reset = () => {
    counters.health = 0;
    counters.capabilities = 0;
    counters.execute = 0;
    counters.totalServiceBindingCalls = 0;
  };
  const gateway = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      counters.totalServiceBindingCalls += 1;
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path === "/health") {
        counters.health += 1;
        return Response.json({
          status: "ok",
          apiVersion: "v1",
          contractVersion: "1.2.0",
        });
      }
      const auth = req.headers.get("authorization") ?? "";
      const authorized =
        auth === `Bearer ${PROOF}` || auth.startsWith("Poros-Delegation ");
      if (!authorized) {
        return Response.json(
          {
            requestId: "gw-401",
            error: {
              code: "AUTHENTICATION_FAILED",
              message: "Unauthorized.",
              retryable: false,
              source: "gateway",
              usage: { upstreamDispatched: false, requests: 0 },
            },
          },
          { status: 401 },
        );
      }
      if (path === "/v1/capabilities") {
        counters.capabilities += 1;
        return Response.json(TEST_CAPS);
      }
      if (path === "/v1/providers/mock/execute" && req.method === "POST") {
        counters.execute += 1;
        return Response.json({
          requestId: `gw-exec-${counters.execute}`,
          provider: "mock",
          operation: "search",
          data: {
            opportunities: [
              {
                title: "Synthetic Backend Engineer",
                language: "en",
                company: "Poros Test Corp",
                excerpt: "Remote TypeScript role.",
                locations: ["Remote"],
                remoteEligible: true,
                geoRestrictions: null,
                employmentTypes: ["full-time"],
                salary: null,
                requiredSkills: ["TypeScript"],
                publishedAt: "2026-12-18T00:00:00Z",
                updatedAt: null,
                applicationUrl: "https://jobs.example/1",
                visaSponsorship: null,
                timezones: ["UTC+0"],
                workingHourOverlap: null,
                seniority: "senior",
                fieldStates: {
                  remoteEligible: "confirmed",
                  candidateClassification: "confirmed",
                },
                sources: [
                  {
                    provider: "mock",
                    url: "https://jobs.example/1",
                    postingId: "mock-1",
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
          metadata: { durationMs: 5, quotaUnits: 1 },
        });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  };
  return { gateway, counters, reset };
}

function createInstrumentedOAuthState(
  base: NonNullable<McpWorkerBindings["OAUTH_STATE"]>,
) {
  const counters = { active: 0 };
  const reset = () => {
    counters.active = 0;
  };
  const wrapped = {
    getByName(name: string) {
      const stub = base.getByName(name);
      return {
        active(id: string) {
          counters.active += 1;
          return stub.active(id);
        },
        claim(id: string, seconds: number) {
          return stub.claim(id, seconds);
        },
        registerCode(id: string) {
          return stub.registerCode(id);
        },
        admitRegistration(
          callerKey?: string,
          limits?: {
            readonly globalLimit?: number;
            readonly perCallerLimit?: number;
          },
        ) {
          return stub.admitRegistration(callerKey, limits);
        },
        exchange(request: Request) {
          return stub.exchange(request);
        },
        exchangeWithTelemetry(request: Request) {
          return stub.exchangeWithTelemetry(request);
        },
      };
    },
  } as unknown as NonNullable<McpWorkerBindings["OAUTH_STATE"]>;
  return { wrapped, counters, reset };
}

function extractCallbackUrl(html: string): URL {
  const href = html.match(/<a[^>]*\shref="([^"]*)"/)?.[1];
  if (!href) throw new Error("Missing completion link");
  return new URL(
    href
      .replaceAll("&amp;", "&")
      .replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">"),
  );
}

async function issueOAuthTokens(
  app: ReturnType<typeof createMcpWorkerApp>,
  bindings: McpWorkerBindings,
) {
  const req = (path: string, init?: RequestInit) =>
    app.request(ORIGIN + path, init, bindings, createExecutionContext());
  const reg = await req("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Unsupported Method Perf Client",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    }),
  });
  expect(reg.status).toBe(201);
  const { client_id: clientId } = await reg.json<{ client_id: string }>();

  const verifier = "m".repeat(48);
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

  const consentRes = await req(
    "/authorize?" +
      new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT,
        response_type: "code",
        scope: "poros:read poros:search offline_access",
        resource: RESOURCE,
        state: "method-test",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }),
  );
  const html = await consentRes.text();
  const handle = html.match(/name="handle"\s+value="([^"]+)"/)?.[1];
  const approved = await req("/authorize", {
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
  const tokenRes = await req("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      client_id: clientId,
      resource: RESOURCE,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = await tokenRes.json<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
  }>();
  return { clientId, tokens };
}

async function createTestSetup(authMode: McpAuthMode) {
  let clockMs = Date.now();
  const logs: McpWorkerLogEntry[] = [];
  const gateway = createInstrumentedGateway();
  const oauthState = createInstrumentedOAuthState(env.OAUTH_STATE!);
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
    MCP_AUTH_MODE: authMode,
    MCP_OAUTH_ISSUER: ORIGIN,
    MCP_GATEWAY_TRANSPORT: "service-binding",
    MCP_ALLOWED_ORIGINS: "https://allowed.example",
    MCP_DELEGATION_KID: "fixture",
    MCP_DELEGATION_AUDIENCE: "local-gateway",
    MCP_DELEGATION_PRIVATE_JWK: privateJwk,
    ...(authMode === "hybrid"
      ? { MCP_LEGACY_TOKEN_DIGESTS: await digest(PROOF) }
      : {}),
    GATEWAY: gateway.gateway,
    OAUTH_STATE: oauthState.wrapped,
    RL_MCP_PREAUTH: createMemoryLimiter(500),
    RL_MCP_UNAUTHENTICATED: createMemoryLimiter(500),
    RL_MCP_PRINCIPAL: createMemoryLimiter(500),
  };
  return {
    app,
    bindings,
    gateway,
    oauthState,
    logs,
    advanceSeconds: (seconds: number) => {
      clockMs += seconds * 1000;
    },
  };
}

describe("unsupported MCP HTTP methods (GET / DELETE) optimization and security matrix", () => {
  it("avoids all Gateway health, capabilities, and Service Binding calls on valid OAuth GET/DELETE while enforcing auth, expiry, revocation, Origin, and rate limits", async () => {
    for (const mode of ["oauth", "hybrid"] as const) {
      const setup = await createTestSetup(mode);
      const { clientId, tokens } = await issueOAuthTokens(
        setup.app,
        setup.bindings,
      );

      for (const method of ["GET", "DELETE"] as const) {
        // 1. Unauthenticated -> 401 with OAuth discovery challenge; zero DO or Gateway calls
        setup.gateway.reset();
        setup.oauthState.reset();
        const unauth = await setup.app.request(
          RESOURCE,
          { method },
          setup.bindings,
          createExecutionContext(),
        );
        expect(unauth.status, `${mode} ${method} unauth`).toBe(401);
        expect(unauth.headers.get("www-authenticate")).toBe(
          `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search offline_access"`,
        );
        expect(unauth.headers.get("x-request-id")).toBeTruthy();
        expect(setup.oauthState.counters.active).toBe(0);
        expect(setup.gateway.counters.totalServiceBindingCalls).toBe(0);

        // 2. Disallowed Origin -> 403 ORIGIN_NOT_ALLOWED; zero DO or Gateway calls
        setup.gateway.reset();
        setup.oauthState.reset();
        const badOrigin = await setup.app.request(
          RESOURCE,
          {
            method,
            headers: {
              origin: "https://evil.example",
              authorization: `Bearer ${tokens.access_token}`,
            },
          },
          setup.bindings,
          createExecutionContext(),
        );
        expect(badOrigin.status, `${mode} ${method} bad origin`).toBe(403);
        expect(
          ((await badOrigin.json()) as { error: { code: string } }).error.code,
        ).toBe("ORIGIN_NOT_ALLOWED");
        expect(setup.oauthState.counters.active).toBe(0);
        expect(setup.gateway.counters.totalServiceBindingCalls).toBe(0);

        // 3. Valid OAuth token -> 405 METHOD_NOT_ALLOWED + Allow: POST with ZERO Gateway calls
        setup.gateway.reset();
        setup.oauthState.reset();
        const valid = await setup.app.request(
          RESOURCE,
          {
            method,
            headers: { authorization: `Bearer ${tokens.access_token}` },
          },
          setup.bindings,
          createExecutionContext(),
        );
        expect(valid.status, `${mode} ${method} valid OAuth`).toBe(405);
        expect(valid.headers.get("allow")).toBe("POST");
        expect(valid.headers.get("x-request-id")).toBeTruthy();
        expect(
          ((await valid.json()) as { error: { code: string } }).error.code,
        ).toBe("METHOD_NOT_ALLOWED");
        // Deterministic operation-count assertions: 0 Gateway calls, 1 DO revocation check
        expect(setup.gateway.counters.health).toBe(0);
        expect(setup.gateway.counters.capabilities).toBe(0);
        expect(setup.gateway.counters.execute).toBe(0);
        expect(setup.gateway.counters.totalServiceBindingCalls).toBe(0);
        expect(setup.oauthState.counters.active).toBe(1);

        // 4. Invalid OAuth token -> 401 invalid_token with ZERO Gateway calls
        setup.gateway.reset();
        setup.oauthState.reset();
        const invalid = await setup.app.request(
          RESOURCE,
          {
            method,
            headers: {
              authorization: "Bearer unknown_invalid_oauth_token_123",
            },
          },
          setup.bindings,
          createExecutionContext(),
        );
        expect(invalid.status, `${mode} ${method} invalid OAuth`).toBe(401);
        expect(invalid.headers.get("www-authenticate")).toContain(
          'error="invalid_token"',
        );
        expect(setup.gateway.counters.totalServiceBindingCalls).toBe(0);
      }

      // 5. Expired OAuth token (deterministic clock past 900s) -> 401 token_expired with ZERO Gateway calls
      setup.advanceSeconds(tokens.expires_in + 10);
      for (const method of ["GET", "DELETE"] as const) {
        setup.gateway.reset();
        const expired = await setup.app.request(
          RESOURCE,
          {
            method,
            headers: { authorization: `Bearer ${tokens.access_token}` },
          },
          setup.bindings,
          createExecutionContext(),
        );
        expect(expired.status, `${mode} ${method} expired OAuth`).toBe(401);
        expect(expired.headers.get("www-authenticate")).toContain(
          'error="invalid_token"',
        );
        expect(setup.gateway.counters.totalServiceBindingCalls).toBe(0);
      }

      // 6. Revoked OAuth token -> 401 token_inactive_or_revoked with ZERO Gateway calls
      setup.advanceSeconds(-(tokens.expires_in + 10));
      const revoked = await setup.app.request(
        ORIGIN + "/oauth/token",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            token: tokens.refresh_token,
          }),
        },
        setup.bindings,
        createExecutionContext(),
      );
      expect(revoked.status).toBe(200);
      for (const method of ["GET", "DELETE"] as const) {
        setup.gateway.reset();
        const afterRevoke = await setup.app.request(
          RESOURCE,
          {
            method,
            headers: { authorization: `Bearer ${tokens.access_token}` },
          },
          setup.bindings,
          createExecutionContext(),
        );
        expect(afterRevoke.status, `${mode} ${method} revoked OAuth`).toBe(401);
        expect(afterRevoke.headers.get("www-authenticate")).toContain(
          'error="invalid_token"',
        );
        expect(setup.gateway.counters.totalServiceBindingCalls).toBe(0);
      }

      // 7. Rate limit enforcement on GET and DELETE (pre-auth and unauthenticated buckets)
      const tightPreAuth: McpWorkerBindings = {
        ...setup.bindings,
        RL_MCP_PREAUTH: createMemoryLimiter(1),
      };
      const firstPre = await setup.app.request(
        RESOURCE,
        { method: "GET" },
        tightPreAuth,
        createExecutionContext(),
      );
      expect(firstPre.status).toBe(401);
      const secondPre = await setup.app.request(
        RESOURCE,
        { method: "DELETE" },
        tightPreAuth,
        createExecutionContext(),
      );
      expect(secondPre.status).toBe(429);
      expect(secondPre.headers.get("retry-after")).toBeTruthy();

      const tightUnauth: McpWorkerBindings = {
        ...setup.bindings,
        RL_MCP_UNAUTHENTICATED: createMemoryLimiter(1),
      };
      const firstUnauth = await setup.app.request(
        RESOURCE,
        { method: "GET" },
        tightUnauth,
        createExecutionContext(),
      );
      expect(firstUnauth.status).toBe(401);
      const secondUnauth = await setup.app.request(
        RESOURCE,
        { method: "DELETE" },
        tightUnauth,
        createExecutionContext(),
      );
      expect(secondUnauth.status).toBe(429);
      expect(secondUnauth.headers.get("retry-after")).toBeTruthy();
    }
  });

  it("preserves Bearer authentication semantics on GET/DELETE in bearer and hybrid modes and keeps all POST /mcp flows working", async () => {
    // 1. Bearer mode GET/DELETE matrix
    const bearerSetup = await createTestSetup("bearer");
    for (const method of ["GET", "DELETE"] as const) {
      bearerSetup.gateway.reset();
      const unauth = await bearerSetup.app.request(
        RESOURCE,
        { method },
        bearerSetup.bindings,
        createExecutionContext(),
      );
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toBe(
        'Bearer realm="poros-mcp"',
      );
      expect(bearerSetup.gateway.counters.totalServiceBindingCalls).toBe(0);

      bearerSetup.gateway.reset();
      const invalidBearer = await bearerSetup.app.request(
        RESOURCE,
        {
          method,
          headers: { authorization: "Bearer pgw_invalid_bearer_token_99999" },
        },
        bearerSetup.bindings,
        createExecutionContext(),
      );
      expect(invalidBearer.status).toBe(401);

      bearerSetup.gateway.reset();
      const validBearer = await bearerSetup.app.request(
        RESOURCE,
        {
          method,
          headers: { authorization: `Bearer ${PROOF}` },
        },
        bearerSetup.bindings,
        createExecutionContext(),
      );
      expect(validBearer.status).toBe(405);
      expect(validBearer.headers.get("allow")).toBe("POST");
      expect(bearerSetup.gateway.counters.health).toBe(0);
      expect(bearerSetup.gateway.counters.capabilities).toBe(1);
      expect(bearerSetup.gateway.counters.execute).toBe(0);
    }

    // 2. Hybrid mode legacy Bearer GET/DELETE
    const hybridSetup = await createTestSetup("hybrid");
    for (const method of ["GET", "DELETE"] as const) {
      hybridSetup.gateway.reset();
      const validLegacy = await hybridSetup.app.request(
        RESOURCE,
        {
          method,
          headers: { authorization: `Bearer ${PROOF}` },
        },
        hybridSetup.bindings,
        createExecutionContext(),
      );
      expect(validLegacy.status).toBe(405);
      expect(validLegacy.headers.get("allow")).toBe("POST");
      expect(hybridSetup.gateway.counters.health).toBe(0);
      expect(hybridSetup.gateway.counters.capabilities).toBe(1);
      expect(hybridSetup.gateway.counters.execute).toBe(0);
    }

    // 3. Valid POST /mcp initialize, notification (202), tools/list, and poros_search remain intact
    const oauthSetup = await createTestSetup("oauth");
    const { tokens } = await issueOAuthTokens(
      oauthSetup.app,
      oauthSetup.bindings,
    );
    const mcpHeaders = {
      authorization: `Bearer ${tokens.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };

    // Unauthenticated POST /mcp discovery still returns 401 with offline_access
    const discovery = await oauthSetup.app.request(
      RESOURCE,
      { method: "POST" },
      oauthSetup.bindings,
      createExecutionContext(),
    );
    expect(discovery.status).toBe(401);
    expect(discovery.headers.get("www-authenticate")).toContain(
      'scope="poros:read poros:search offline_access"',
    );

    // POST initialize -> 200 (runs health + capabilities)
    oauthSetup.gateway.reset();
    const initRes = await oauthSetup.app.request(
      RESOURCE,
      {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "post-check-client", version: "1" },
          },
        }),
      },
      oauthSetup.bindings,
      createExecutionContext(),
    );
    expect(initRes.status).toBe(200);
    expect(oauthSetup.gateway.counters.health).toBe(1);
    expect(oauthSetup.gateway.counters.capabilities).toBe(1);
    expect(oauthSetup.gateway.counters.execute).toBe(0);

    // POST notifications/initialized -> 202 Accepted
    const notifRes = await oauthSetup.app.request(
      RESOURCE,
      {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      },
      oauthSetup.bindings,
      createExecutionContext(),
    );
    expect(notifRes.status).toBe(202);

    // POST tools/list -> 200
    const listRes = await oauthSetup.app.request(
      RESOURCE,
      {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      },
      oauthSetup.bindings,
      createExecutionContext(),
    );
    expect(listRes.status).toBe(200);
    expect(await listRes.text()).toContain("poros_search");

    // POST tools/call poros_search -> 200 + executes mock provider
    oauthSetup.gateway.reset();
    const searchRes = await oauthSetup.app.request(
      RESOURCE,
      {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "poros_search",
            arguments: { query: "Backend", providers: ["mock"] },
          },
        }),
      },
      oauthSetup.bindings,
      createExecutionContext(),
    );
    expect(searchRes.status).toBe(200);
    expect(oauthSetup.gateway.counters.execute).toBe(1);
    expect(await searchRes.text()).toContain("Synthetic Backend Engineer");
  });
});
