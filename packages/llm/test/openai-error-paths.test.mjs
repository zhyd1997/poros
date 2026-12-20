import assert from "node:assert/strict";
import test from "node:test";
import {
  LlmUpstreamError,
  createOpenAICompatibleQueryExpander,
  environmentLlmCredentialResolver,
} from "@workspace/llm";

const sentinel = "test-only-llm-secret";
const ctx = { model: "gpt-4o-mini", signal: new AbortController().signal };

function expander(fetchImpl) {
  return createOpenAICompatibleQueryExpander(
    {},
    {
      resolveCredential: environmentLlmCredentialResolver({
        OPENAI_API_KEY: sentinel,
      }),
      fetch: fetchImpl,
    },
  );
}

test("LLM status mapping covers credit, timeout, invalid request, and Retry-After variants", async () => {
  const cases = [
    [403, "unauthorized"],
    [402, "credit-exhausted"],
    [408, "timeout"],
    [400, "invalid-request"],
    [500, "unavailable"],
    [501, "unavailable"],
  ];
  for (const [status, kind] of cases) {
    const retryAfter =
      status === 402
        ? "120"
        : status === 408
          ? new Date(Date.now() + 5_000).toUTCString()
          : "not-a-date";
    await assert.rejects(
      expander(
        async () =>
          new Response("nope", {
            status,
            headers: { "retry-after": retryAfter },
          }),
      ).expand("Frontend", ctx),
      (err) =>
        err instanceof LlmUpstreamError &&
        err.kind === kind &&
        err.status === status &&
        !String(err).includes(sentinel),
    );
  }
});

test("LLM transport, empty body, invalid UTF-8, and abort during body read fail safely", async () => {
  await assert.rejects(
    expander(async () => {
      throw new Error("network " + sentinel);
    }).expand("Frontend", ctx),
    (err) =>
      err instanceof LlmUpstreamError &&
      err.kind === "unavailable" &&
      !String(err).includes(sentinel),
  );

  await assert.rejects(
    expander(async () => new Response(null, { status: 200 })).expand(
      "Frontend",
      ctx,
    ),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );

  await assert.rejects(
    expander(
      async () =>
        new Response(Uint8Array.from([0xff, 0xfe, 0xfd]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ).expand("Frontend", ctx),
    (err) => !String(err).includes(sentinel),
  );

  const hanging = expander(async (_url, init) => {
    const stream = new ReadableStream({
      start(controller) {
        init.signal.addEventListener("abort", () => {
          controller.error(init.signal.reason ?? new Error("Aborted"));
        });
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  const controller = new AbortController();
  const pending = hanging.expand("Frontend", {
    model: "gpt-4o-mini",
    signal: controller.signal,
  });
  controller.abort(new DOMException("Cancelled", "AbortError"));
  await assert.rejects(pending);
});

test("LLM expansion parsing rejects invalid envelopes and accepts fenced JSON queries", async () => {
  const invalidPayloads = [
    ["not-an-object"],
    { choices: [] },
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
      choices: [{ message: { content: JSON.stringify({ queries: [12] }) } }],
    },
    {
      choices: [
        {
          message: {
            content: JSON.stringify({ queries: [" "] }),
          },
        },
      ],
    },
    {
      choices: [
        {
          message: {
            content: JSON.stringify({ queries: ["x".repeat(513)] }),
          },
        },
      ],
    },
  ];
  for (const payload of invalidPayloads) {
    await assert.rejects(
      expander(async () => Response.json(payload)).expand("Frontend", ctx),
      (err) =>
        err instanceof LlmUpstreamError && err.kind === "invalid-response",
    );
  }

  const fenced = await expander(async () =>
    Response.json({
      choices: [
        {
          message: {
            content: '```json\n{"queries":["  UI   Engineer  "]}\n```',
          },
        },
      ],
      usage: { prompt_tokens: -1, completion_tokens: 3, cost: "n/a" },
    }),
  ).expand("Frontend", ctx);
  assert.deepEqual(fenced.queries, ["UI Engineer"]);
  assert.equal(fenced.usage.inputTokens, null);
  assert.equal(fenced.usage.outputTokens, 3);
  assert.equal(fenced.usage.reportedCost, null);

  const noUsage = await expander(async () =>
    Response.json({
      choices: [
        { message: { content: JSON.stringify({ queries: ["Frontend"] }) } },
      ],
      usage: { prompt_tokens: "x" },
    }),
  ).expand("Frontend", ctx);
  assert.equal(noUsage.usage, undefined);
});
