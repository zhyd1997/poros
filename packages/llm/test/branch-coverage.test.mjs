import assert from "node:assert/strict";
import test from "node:test";
import {
  LlmUpstreamError,
  createOpenAICompatibleQueryExpander,
} from "../dist/index.js";

function makeExpander(fetchImpl, opts = {}, cred = "sk-test-placeholder") {
  return createOpenAICompatibleQueryExpander(
    {
      baseUrl: "https://llm.example.test/v1",
      ...opts,
    },
    {
      fetch: fetchImpl,
      resolveCredential: () => cred,
    },
  );
}

function makeStreamResponse(chunks, { status = 200, headers = {} } = {}) {
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      const next = chunks[i++];
      if (next instanceof Error) {
        controller.error(next);
        return;
      }
      controller.enqueue(
        typeof next === "string" ? new TextEncoder().encode(next) : next,
      );
    },
  });
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("llm expander handles streamed JSON, multi-chunk bodies, and empty/malformed responses", async () => {
  const okExpander = makeExpander(async () =>
    makeStreamResponse([
      '{"choices":[{"message":{"content":"{\\"queries\\":[\\"staff ts\\",',
      '\\"senior ts\\"]}"}}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}',
    ]),
  );
  const ok = await okExpander.expand("typescript", {
    model: "gpt-test",
    signal: new AbortController().signal,
  });
  assert.deepEqual(ok.queries, ["staff ts", "senior ts"]);

  // Invalid Content-Length
  const badCl = makeExpander(async () =>
    makeStreamResponse(["{}"], { headers: { "Content-Length": "abc" } }),
  );
  await assert.rejects(
    () =>
      badCl.expand("ts", {
        model: "gpt-test",
        signal: new AbortController().signal,
      }),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );

  // Oversized Content-Length
  const bigCl = makeExpander(async () =>
    makeStreamResponse(["{}"], { headers: { "Content-Length": "99999999" } }),
  );
  await assert.rejects(
    () =>
      bigCl.expand("ts", {
        model: "gpt-test",
        signal: new AbortController().signal,
      }),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );

  // Oversized streamed body without Content-Length
  const bigChunk = "x".repeat(200_000);
  const bigStream = makeExpander(async () =>
    makeStreamResponse([bigChunk, bigChunk, bigChunk]),
  );
  await assert.rejects(
    () =>
      bigStream.expand("ts", {
        model: "gpt-test",
        signal: new AbortController().signal,
      }),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );

  // Malformed JSON payload
  const badJson = makeExpander(async () => makeStreamResponse(["{not-json"]));
  await assert.rejects(
    () =>
      badJson.expand("ts", {
        model: "gpt-test",
        signal: new AbortController().signal,
      }),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );

  // Stream error mid-body
  const brokenStream = makeExpander(async () =>
    makeStreamResponse(['{"partial":', new Error("socket reset")]),
  );
  await assert.rejects(
    () =>
      brokenStream.expand("ts", {
        model: "gpt-test",
        signal: new AbortController().signal,
      }),
    (err) => err instanceof LlmUpstreamError || err instanceof Error,
  );
});

test("llm expander handles Retry-After (seconds and HTTP date), 429/5xx/401, abort, and credential failure", async () => {
  const r429Num = makeExpander(
    async () =>
      new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "12" },
      }),
  );
  await assert.rejects(
    () =>
      r429Num.expand("ts", {
        model: "gpt-test",
        signal: new AbortController().signal,
      }),
    (err) =>
      err instanceof LlmUpstreamError &&
      err.kind === "rate-limited" &&
      err.retryAfterMs === 12000,
  );

  const future = new Date(Date.now() + 5_000).toUTCString();
  const r429Date = makeExpander(
    async () =>
      new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": future },
      }),
  );
  await assert.rejects(
    () =>
      r429Date.expand("ts", {
        model: "gpt-test",
        signal: new AbortController().signal,
      }),
    (err) =>
      err instanceof LlmUpstreamError &&
      err.kind === "rate-limited" &&
      err.retryAfterMs > 0,
  );

  for (const [status, expectedKind] of [
    [401, "unauthorized"],
    [403, "unauthorized"],
    [400, "invalid-request"],
    [502, "unavailable"],
  ]) {
    const exp = makeExpander(async () => new Response("err", { status }));
    await assert.rejects(
      () =>
        exp.expand("ts", {
          model: "gpt-test",
          signal: new AbortController().signal,
        }),
      (err) => err instanceof LlmUpstreamError && err.kind === expectedKind,
    );
  }

  // Missing/throwing credential
  const badCred = createOpenAICompatibleQueryExpander(
    { baseUrl: "https://llm.example.test/v1" },
    {
      fetch: async () => {
        throw new Error("should not dispatch");
      },
      resolveCredential: () => {
        throw new Error("secret store down");
      },
    },
  );
  await assert.rejects(
    () =>
      badCred.expand("ts", {
        model: "gpt-test",
        signal: new AbortController().signal,
      }),
    (err) =>
      err instanceof LlmUpstreamError &&
      err.kind === "unauthorized" &&
      !err.upstreamDispatched,
  );

  // Mid-stream abort
  const ac = new AbortController();
  const abortExp = makeExpander(
    async () =>
      new Response(
        new ReadableStream({
          pull() {
            ac.abort(new DOMException("aborted", "AbortError"));
            return new Promise(() => {});
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  );
  await assert.rejects(() =>
    abortExp.expand("ts", { model: "gpt-test", signal: ac.signal }),
  );
});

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
