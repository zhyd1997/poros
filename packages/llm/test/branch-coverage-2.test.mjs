import assert from "node:assert/strict";
import test from "node:test";
import {
  LlmUpstreamError,
  createOpenAICompatibleQueryExpander,
} from "../dist/index.js";
import { makeExpander } from "./branch-coverage-helpers.mjs";

test("llm expander covers 402/408/500/501/302 status mapping, null body, invalid UTF-8, malformed envelopes, secret echo, fenced JSON, usage, and config validation", async () => {
  const sentinel = "sk-llm-secret-sentinel-123";
  const ctx = { model: "gpt-4o-mini", signal: new AbortController().signal };

  for (const [status, kind, retryAfter] of [
    [402, "credit-exhausted", "120"],
    [408, "timeout", new Date(Date.now() + 5_000).toUTCString()],
    [500, "unavailable", "not-a-date"],
    [501, "unavailable", ""],
    [302, "invalid-response", ""],
    [400, "invalid-request", "not-a-date"],
  ]) {
    const exp = makeExpander(
      async () =>
        new Response("nope", {
          status,
          headers: retryAfter ? { "retry-after": retryAfter } : {},
        }),
      {},
      sentinel,
    );
    await assert.rejects(
      () => exp.expand("Frontend", ctx),
      (err) =>
        err instanceof LlmUpstreamError &&
        err.kind === kind &&
        err.status === status &&
        !String(err).includes(sentinel),
    );
  }

  // Transport throw redacts secret
  await assert.rejects(
    () =>
      makeExpander(
        async () => {
          throw new Error(`network ${sentinel}`);
        },
        {},
        sentinel,
      ).expand("Frontend", ctx),
    (err) =>
      err instanceof LlmUpstreamError &&
      err.kind === "unavailable" &&
      !String(err).includes(sentinel),
  );

  // Null body & invalid UTF-8
  await assert.rejects(
    () =>
      makeExpander(
        async () => new Response(null, { status: 200 }),
        {},
        sentinel,
      ).expand("Frontend", ctx),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );
  await assert.rejects(
    () =>
      makeExpander(
        async () =>
          new Response(Uint8Array.from([0xff, 0xfe, 0xfd]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        {},
        sentinel,
      ).expand("Frontend", ctx),
    (err) => !String(err).includes(sentinel),
  );

  // Missing / non-ASCII credential -> unauthorized before dispatch
  for (const badCred of [undefined, "bad cred with spaces"]) {
    const exp = createOpenAICompatibleQueryExpander(
      { baseUrl: "https://llm.example.test/v1" },
      {
        fetch: async () => {
          throw new Error("must not fetch");
        },
        resolveCredential: () => badCred,
      },
    );
    await assert.rejects(
      () => exp.expand("Frontend", ctx),
      (err) =>
        err instanceof LlmUpstreamError &&
        err.kind === "unauthorized" &&
        !err.upstreamDispatched,
    );
  }

  // Malformed response envelopes & expanded query validation (including secret echo)
  const invalidPayloads = [
    ["not-an-object"],
    { choices: [] },
    { choices: [null] },
    { choices: [{ message: null }] },
    { choices: [{ message: { content: "   " } }] },
    { choices: [{ message: { content: JSON.stringify(["UI"]) } }] },
    {
      choices: [
        {
          message: {
            content: JSON.stringify({ queries: ["UI"], extra: true }),
          },
        },
      ],
    },
    {
      choices: [
        { message: { content: JSON.stringify({ queries: ["a", "b", "c"] }) } },
      ],
    },
    { choices: [{ message: { content: JSON.stringify({ queries: [12] }) } }] },
    { choices: [{ message: { content: JSON.stringify({ queries: [" "] }) } }] },
    {
      choices: [
        {
          message: { content: JSON.stringify({ queries: ["x".repeat(513)] }) },
        },
      ],
    },
    {
      choices: [
        {
          message: {
            content: JSON.stringify({ queries: [`leak ${sentinel}`] }),
          },
        },
      ],
    },
  ];
  for (const payload of invalidPayloads) {
    await assert.rejects(
      () =>
        makeExpander(async () => Response.json(payload), {}, sentinel).expand(
          "Frontend",
          ctx,
        ),
      (err) =>
        err instanceof LlmUpstreamError && err.kind === "invalid-response",
    );
  }

  // Fenced JSON, control-char normalization, valid cost vs negative tokens, and all-null usage
  const fenced = await makeExpander(
    async () =>
      Response.json({
        choices: [
          {
            message: {
              content: '```json\n{"queries":["  UI\\u0007  Engineer  "]}\n```',
            },
          },
        ],
        usage: { prompt_tokens: -1, completion_tokens: 3, cost: 0.01 },
      }),
    {},
    sentinel,
  ).expand("Frontend", ctx);
  assert.deepEqual(fenced.queries, ["UI Engineer"]);
  assert.equal(fenced.usage?.inputTokens, null);
  assert.equal(fenced.usage?.outputTokens, 3);
  assert.deepEqual(fenced.usage?.reportedCost, {
    amount: 0.01,
    currency: "USD",
  });

  const noUsage = await makeExpander(
    async () =>
      Response.json({
        choices: [
          { message: { content: JSON.stringify({ queries: ["Frontend"] }) } },
        ],
        usage: { prompt_tokens: "x", cost: -1 },
      }),
    {},
    sentinel,
  ).expand("Frontend", ctx);
  assert.equal(noUsage.usage, undefined);

  const nonObjectUsage = await makeExpander(
    async () =>
      Response.json({
        choices: [
          { message: { content: JSON.stringify({ queries: ["Frontend"] }) } },
        ],
        usage: [],
      }),
    {},
    sentinel,
  ).expand("Frontend", ctx);
  assert.equal(nonObjectUsage.usage, undefined);

  // Config validation & hostPolicy enforcement
  assert.throws(() => createOpenAICompatibleQueryExpander(null));
  assert.throws(() => createOpenAICompatibleQueryExpander({ unknown: true }));
  assert.throws(() =>
    createOpenAICompatibleQueryExpander({ baseUrl: "http://insecure.test/v1" }),
  );
  assert.throws(() =>
    createOpenAICompatibleQueryExpander({ baseUrl: "not-a-url" }),
  );
  assert.throws(() =>
    createOpenAICompatibleQueryExpander(
      { baseUrl: "https://evil.example/v1" },
      { hostPolicy: { allowedBaseUrlOrigins: ["https://allowed.example"] } },
    ),
  );
  assert.throws(() =>
    createOpenAICompatibleQueryExpander({ credentialEnvVar: "bad-var" }),
  );
  assert.throws(() =>
    createOpenAICompatibleQueryExpander(
      { credentialEnvVar: "OTHER_KEY" },
      { hostPolicy: { allowedCredentialEnvVars: ["OPENAI_API_KEY"] } },
    ),
  );
  assert.throws(() => createOpenAICompatibleQueryExpander({ id: "BAD ID" }));
  assert.throws(() => createOpenAICompatibleQueryExpander({ temperature: 2 }));
  assert.throws(() => createOpenAICompatibleQueryExpander({ maxTokens: 5 }));
  assert.throws(() => createOpenAICompatibleQueryExpander({ maxQueries: 9 }));
});
