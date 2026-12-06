import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  createOpenAICompatibleQueryExpander,
  environmentLlmCredentialResolver,
} from "@workspace/llm";

const sentinel = "test-only-llm-secret";
const ctx = { model: "gpt-4o-mini", signal: new AbortController().signal };

test("OpenAI-compatible expander sends bounded JSON request, validates output, and reports token/cost usage", async () => {
  let calls = 0;
  const expander = createOpenAICompatibleQueryExpander(
    {
      id: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1/",
      credentialEnvVar: "OPENROUTER_API_KEY",
      maxQueries: 2,
      maxTokens: 128,
      temperature: 0.1,
    },
    {
      resolveCredential: environmentLlmCredentialResolver({
        OPENROUTER_API_KEY: sentinel,
      }),
      fetch: async (url, init) => {
        calls++;
        assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "manual");
        assert.equal(init.credentials, "omit");
        assert.equal(init.signal, ctx.signal);
        assert.equal(init.headers.Authorization, "Bearer " + sentinel);
        const body = JSON.parse(init.body);
        assert.equal(body.model, "gpt-4o-mini");
        assert.equal(body.max_tokens, 128);
        assert.equal(body.temperature, 0.1);
        assert.deepEqual(body.response_format, { type: "json_object" });
        assert.equal(body.messages[1].content, "Frontend Engineer");
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  queries: ["UI Engineer", "React Frontend Developer"],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 42, completion_tokens: 18, cost: 0.0004 },
        });
      },
    },
  );
  assert.equal(expander.id, "openrouter");
  const result = await expander.expand("Frontend Engineer", ctx);
  assert.equal(calls, 1);
  assert.deepEqual(result, {
    queries: ["UI Engineer", "React Frontend Developer"],
    usage: {
      inputTokens: 42,
      outputTokens: 18,
      reportedCost: { amount: 0.0004, currency: "USD" },
    },
  });
});

test("config rejects embedded secrets, insecure URLs, and out-of-range bounds", () => {
  for (const invalid of [
    { apiKey: sentinel },
    { baseUrl: "http://api.openai.com/v1" },
    { baseUrl: "https://user:pass@api.openai.com/v1" },
    { maxQueries: 3 },
    { maxTokens: 10000 },
    { temperature: 2 },
    { id: "BAD ID" },
    { credentialEnvVar: "lowercase" },
  ]) {
    assert.throws(() => createOpenAICompatibleQueryExpander(invalid));
  }
});

test("missing credentials, upstream errors, redirects, malformed outputs, and echoed secrets fail safely without leaking credentials", async () => {
  const noKey = createOpenAICompatibleQueryExpander(
    {},
    {
      fetch: () => assert.fail("should not call fetch without key"),
    },
  );
  await assert.rejects(noKey.expand("Frontend", ctx), /credential/);

  const throwingResolver = createOpenAICompatibleQueryExpander(
    {},
    {
      resolveCredential: async () => {
        throw new Error(sentinel);
      },
      fetch: () => assert.fail("should not call fetch"),
    },
  );
  await assert.rejects(
    throwingResolver.expand("Frontend", ctx),
    (err) => !err.message.includes(sentinel),
  );

  for (const response of [
    new Response(sentinel, { status: 401 }),
    new Response(sentinel, {
      status: 302,
      headers: { location: "https://evil.invalid/" + sentinel },
    }),
    new Response(sentinel, { status: 429 }),
    new Response("not-json"),
    new Response("x".repeat(256 * 1024 + 1)),
    Response.json({ choices: [{ message: { content: "not json" } }] }),
    Response.json({
      choices: [
        { message: { content: JSON.stringify({ queries: ["a", "b", "c"] }) } },
      ],
    }),
    Response.json({
      choices: [
        { message: { content: JSON.stringify({ queries: [sentinel] }) } },
      ],
    }),
  ]) {
    const expander = createOpenAICompatibleQueryExpander(
      {},
      {
        resolveCredential: environmentLlmCredentialResolver({
          OPENAI_API_KEY: sentinel,
        }),
        fetch: async () => response,
      },
    );
    await assert.rejects(
      expander.expand("Frontend", ctx),
      (err) => !String(err).includes(sentinel),
    );
  }
});

test("SearchEngine integrates OpenAI-compatible expander and falls back cleanly on upstream failure", async () => {
  const seen = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "stub",
    capabilities: { pagination: false, filters: [] },
    async searchPage(query) {
      seen.push(query.text);
      return {
        opportunities: [],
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
      };
    },
  });

  const failing = createOpenAICompatibleQueryExpander(
    {},
    {
      resolveCredential: environmentLlmCredentialResolver({
        OPENAI_API_KEY: sentinel,
      }),
      fetch: async () => new Response(sentinel, { status: 503 }),
    },
  );
  const engine = new SearchEngine(registry, undefined, [failing]);
  const fallbackResult = await engine.search(
    { query: "Frontend Engineer" },
    {
      providers: ["stub"],
      llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
    },
  );
  assert.deepEqual(seen, ["Frontend Engineer"]);
  assert.equal(fallbackResult.metadata.expansion.status, "fallback");
  assert.equal(fallbackResult.metadata.status, "complete");
  assert.ok(!JSON.stringify(fallbackResult).includes(sentinel));
});

test("hostPolicy restricts allowed baseUrl origins and credentialEnvVar names for future Trusted Gateway use", () => {
  const hostPolicy = {
    allowedBaseUrlOrigins: ["https://api.openai.com"],
    allowedCredentialEnvVars: ["OPENAI_API_KEY"],
  };
  assert.doesNotThrow(() =>
    createOpenAICompatibleQueryExpander(
      {
        baseUrl: "https://api.openai.com/v1",
        credentialEnvVar: "OPENAI_API_KEY",
      },
      { hostPolicy },
    ),
  );
  assert.throws(
    () =>
      createOpenAICompatibleQueryExpander(
        { baseUrl: "https://openrouter.ai/api/v1" },
        { hostPolicy },
      ),
    /origin is not permitted/,
  );
  assert.throws(
    () =>
      createOpenAICompatibleQueryExpander(
        { credentialEnvVar: "AWS_SECRET_ACCESS_KEY" },
        { hostPolicy },
      ),
    /credentialEnvVar is not permitted/,
  );
});
