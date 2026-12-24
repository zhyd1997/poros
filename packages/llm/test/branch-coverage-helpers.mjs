import { createOpenAICompatibleQueryExpander } from "../dist/index.js";

export function makeExpander(
  fetchImpl,
  opts = {},
  cred = "sk-test-placeholder",
) {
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

export function makeStreamResponse(
  chunks,
  { status = 200, headers = {} } = {},
) {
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
