import assert from "node:assert/strict";
import test from "node:test";
import { createMockQueryExpander } from "@workspace/llm";
test("configured mock model IDs select repeatable and independent responses", async () => {
  const fixtures = { frontend: ["UI engineer"], backend: ["API engineer"] };
  const mock = createMockQueryExpander(fixtures);
  fixtures.frontend.push("unexpected");
  const context = { model: "frontend", signal: new AbortController().signal };
  const first = await mock.expand("query", context);
  assert.deepEqual(first, { queries: ["UI engineer"] });
  first.queries.length = 0;
  assert.deepEqual(await mock.expand("query", context), {
    queries: ["UI engineer"],
  });
  assert.deepEqual(
    await mock.expand("query", { ...context, model: "backend" }),
    { queries: ["API engineer"] },
  );
  await assert.rejects(
    mock.expand("query", { ...context, model: "missing" }),
    /Unknown mock model/,
  );
  await assert.rejects(
    mock.expand("query", { ...context, signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
});
