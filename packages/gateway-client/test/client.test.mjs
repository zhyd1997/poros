import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderRegistry,
  SearchEngine,
  getSearchableContent,
  jobOpportunitySchema,
} from "@workspace/core";
import {
  GatewayClient,
  GatewayClientError,
  GatewayConfigError,
  createGatewayQueryExpander,
  createGatewaySearchProvider,
  validateGatewayClientConfig,
} from "../dist/index.js";

const TOKEN = "pgw_test_token_0123456789abcdef";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function sampleJob(provider = "exa", id = "1") {
  return jobOpportunitySchema.parse({
    title: "Senior Frontend Engineer",
    company: "Poros",
    excerpt: "Short excerpt",
    locations: ["Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-01-01T00:00:00Z",
    applicationUrl: "https://example.invalid/jobs/" + id,
    visaSponsorship: null,
    timezones: null,
    seniority: "senior",
    sources: [
      {
        provider,
        url: "https://example.invalid/jobs/" + id,
        postingId: id,
        retrievedAt: "2026-01-01T00:00:00Z",
        evidence: [],
      },
    ],
  });
}

test("validateGatewayClientConfig enforces HTTPS in production and explicit opt-in for loopback HTTP", () => {
  const https = validateGatewayClientConfig({
    baseUrl: "https://gateway.example.com/",
    token: TOKEN,
  });
  assert.equal(https.baseUrl, "https://gateway.example.com");

  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "http://gateway.example.com",
        token: TOKEN,
        allowInsecureLocalhost: true,
      }),
    GatewayConfigError,
  );

  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "http://127.0.0.1:8787",
        token: TOKEN,
      }),
    GatewayConfigError,
  );

  const local = validateGatewayClientConfig({
    baseUrl: "http://127.0.0.1:8787/",
    token: TOKEN,
    allowInsecureLocalhost: true,
  });
  assert.equal(local.baseUrl, "http://127.0.0.1:8787");

  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "https://user:pass@gateway.example.com",
        token: TOKEN,
      }),
    GatewayConfigError,
  );

  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "https://gateway.example.com",
        token: "bad token with spaces",
      }),
    GatewayConfigError,
  );
});

test("GatewayClient rejects 3xx redirects without forwarding Bearer token and redacts token from errors", async () => {
  const seen = [];
  const client = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async (url, init) => {
        seen.push({ url, init });
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.invalid/steal" },
        });
      },
    },
  );

  await assert.rejects(
    () => client.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "UPSTREAM_FAILURE" &&
      !err.message.includes(TOKEN),
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].init.redirect, "manual");
  assert.equal(seen[0].init.credentials, "omit");

  // Error message leaking token is redacted
  const leakingClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async () =>
        jsonResponse(
          {
            requestId: "req-err",
            error: {
              code: "AUTHENTICATION_FAILED",
              message: "Bad token " + TOKEN,
              retryable: false,
            },
          },
          401,
        ),
    },
  );
  await assert.rejects(
    () => leakingClient.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "AUTHENTICATION_FAILED" &&
      !err.message.includes(TOKEN) &&
      err.message.includes("[REDACTED]"),
  );
});

test("GatewayClient restores searchableContents and integrates with SearchEngine and error mapping", async () => {
  const calls = [];
  const client = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        const payload = JSON.parse(String(init.body));
        if (String(url).endsWith("/providers/exa/execute")) {
          return jsonResponse({
            requestId: "req-exa-1",
            provider: "exa",
            operation: "search",
            data: {
              opportunities: [sampleJob("exa", "1")],
              nextCursor: null,
              errors: [],
              usage: {
                requests: 1,
                retries: 0,
                modelInvocations: 0,
                inputTokens: null,
                outputTokens: null,
                reportedCost: null,
                estimatedCost: {
                  amount: 0.005,
                  currency: "USD",
                  basis: "Exa costDollars.total",
                },
              },
              searchableContents: {
                0: "Long description mentioning WebAssembly beyond the short excerpt.",
              },
            },
            metadata: { durationMs: 35, quotaUnits: 1 },
          });
        }
        if (String(url).endsWith("/providers/jobo/execute")) {
          return jsonResponse(
            {
              requestId: "req-jobo-1",
              error: {
                code: "QUOTA_EXCEEDED",
                message: "Daily quota exceeded.",
                retryable: false,
                retryAfterMs: 3600000,
              },
            },
            429,
            { "Retry-After": "3600" },
          );
        }
        if (
          String(url).endsWith("/providers/openai-compatible/execute") &&
          payload.operation === "expand"
        ) {
          return jsonResponse({
            requestId: "req-llm-1",
            provider: "openai-compatible",
            operation: "expand",
            data: {
              queries: ["UI Systems Engineer"],
              usage: { inputTokens: 12, outputTokens: 8 },
            },
            metadata: { durationMs: 40, quotaUnits: 2 },
          });
        }
        return jsonResponse({}, 404);
      },
    },
  );

  const rawExec = await client.executeSearch("exa", {
    operation: "search",
    input: { query: { text: "Frontend", filters: {} }, cursor: null, limit: 10 },
  });
  assert.equal(
    getSearchableContent(rawExec.data.opportunities[0]),
    "Long description mentioning WebAssembly beyond the short excerpt.",
  );
  assert.equal(rawExec.data.searchableContents, undefined);

  // Full SearchEngine run: keyword filter hits searchableContent beyond excerpt,
  // while quota-exceeded provider isolates cleanly as partial failure.
  const registry = new ProviderRegistry();
  registry.register(
    createGatewaySearchProvider({
      id: "exa",
      capabilities: { pagination: false, filters: [] },
      client,
    }),
  );
  registry.register(
    createGatewaySearchProvider({
      id: "jobo",
      capabilities: { pagination: true, filters: [] },
      client,
    }),
  );
  const expander = createGatewayQueryExpander(client);
  const engine = new SearchEngine(registry, undefined, [expander]);
  const result = await engine.search(
    {
      query: "Frontend",
      filters: { includeKeywords: ["WebAssembly"] },
    },
    {
      providers: ["exa", "jobo"],
      llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
    },
  );

  assert.equal(result.metadata.status, "partial");
  assert.equal(result.opportunities.length, 1);
  assert.equal(result.metadata.expansion?.status, "expanded");
  assert.ok(
    result.errors.some(
      (e) => e.provider === "jobo" && e.code === "rate-limited",
    ),
  );
});
