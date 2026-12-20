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
  const ok = await okExpander.expand("typescript", { model: "gpt-test", signal: new AbortController().signal });
  assert.deepEqual(ok.queries, ["staff ts", "senior ts"]);

  // Invalid Content-Length
  const badCl = makeExpander(async () =>
    makeStreamResponse(["{}"], { headers: { "Content-Length": "abc" } }),
  );
  await assert.rejects(
    () =>
      badCl.expand("ts", { model: "gpt-test", signal: new AbortController().signal }),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );

  // Oversized Content-Length
  const bigCl = makeExpander(async () =>
    makeStreamResponse(["{}"], { headers: { "Content-Length": "99999999" } }),
  );
  await assert.rejects(
    () =>
      bigCl.expand("ts", { model: "gpt-test", signal: new AbortController().signal }),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );

  // Oversized streamed body without Content-Length
  const bigChunk = "x".repeat(200_000);
  const bigStream = makeExpander(async () =>
    makeStreamResponse([bigChunk, bigChunk, bigChunk]),
  );
  await assert.rejects(
    () =>
      bigStream.expand("ts", { model: "gpt-test", signal: new AbortController().signal }),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );

  // Malformed JSON payload
  const badJson = makeExpander(async () => makeStreamResponse(["{not-json"]));
  await assert.rejects(
    () =>
      badJson.expand("ts", { model: "gpt-test", signal: new AbortController().signal }),
    (err) => err instanceof LlmUpstreamError && err.kind === "invalid-response",
  );

  // Stream error mid-body
  const brokenStream = makeExpander(async () =>
    makeStreamResponse(['{"partial":', new Error("socket reset")]),
  );
  await assert.rejects(
    () =>
      brokenStream.expand("ts", { model: "gpt-test", signal: new AbortController().signal }),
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
      r429Num.expand("ts", { model: "gpt-test", signal: new AbortController().signal }),
    (err) => err instanceof LlmUpstreamError && err.kind === "rate-limited" && err.retryAfterMs === 12000,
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
      r429Date.expand("ts", { model: "gpt-test", signal: new AbortController().signal }),
    (err) => err instanceof LlmUpstreamError && err.kind === "rate-limited" && err.retryAfterMs > 0,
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
        exp.expand("ts", { model: "gpt-test", signal: new AbortController().signal }),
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
      badCred.expand("ts", { model: "gpt-test", signal: new AbortController().signal }),
    (err) => err instanceof LlmUpstreamError && err.kind === "unauthorized" && !err.upstreamDispatched,
  );

  // Mid-stream abort
  const ac = new AbortController();
  const abortExp = makeExpander(async () =>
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
    abortExp.expand("ts", { model: "gpt-test", signal: ac.signal  }),
  );
});
