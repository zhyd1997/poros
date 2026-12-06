import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, jobOpportunitySchema } from "@workspace/core";
import { createMockProvider } from "@workspace/providers";

const query = { text: "Frontend", filters: {} };
const context = {
  cursor: null,
  limit: 10,
  signal: new AbortController().signal,
};

test("standalone consumer pages through deterministic normalized fixtures", async () => {
  const registry = new ProviderRegistry();
  registry.register(createMockProvider({ pageSize: 1 }));
  const adapter = registry.get("mock");
  const first = await adapter.searchPage(query, context);
  const second = await adapter.searchPage(query, {
    ...context,
    cursor: first.nextCursor,
  });
  assert.equal(first.opportunities.length, 1);
  assert.ok(first.nextCursor);
  assert.equal(second.nextCursor, null);
  assert.notEqual(first.opportunities[0].title, second.opportunities[0].title);
  assert.equal(first.usage.requests, 0);
  assert.deepEqual(first.errors, []);
  assert.deepEqual(await adapter.searchPage(query, context), first);
  const job = jobOpportunitySchema.parse(first.opportunities[0]);
  assert.equal(job.sources[0].provider, "mock");
  for (const key of [
    "visaSponsorship",
    "remoteEligible",
    "salary",
    "publishedAt",
    "requiredSkills",
  ])
    assert.equal(job[key], null);
  first.opportunities[0].sources.length = 0;
  assert.equal(
    (await adapter.searchPage(query, context)).opportunities[0].sources.length,
    1,
  );
});
test("job schema validates provenance, URLs, employment types, and salary bounds", async () => {
  const [job] = (await createMockProvider().searchPage(query, context))
    .opportunities;
  for (const invalid of [
    { sources: [] },
    { applicationUrl: "not a url" },
    { applicationUrl: "https://name:secret@example.com/" },
    { salary: { min: 2, max: 1, period: "hour", currency: "USD" } },
  ]) {
    assert.equal(
      jobOpportunitySchema.safeParse({ ...job, ...invalid }).success,
      false,
    );
  }
  for (const type of [
    "full-time",
    "part-time",
    "contract",
    "freelance",
    "contract-to-hire",
    "paid-open-source",
  ]) {
    assert.ok(
      jobOpportunitySchema.safeParse({ ...job, employmentTypes: [type] })
        .success,
    );
  }
});
test("mock validates its own config, reports invalid pagination, respects caller limits and cancellation", async () => {
  assert.throws(() => createMockProvider({ pageSize: 0 }));
  assert.throws(() => createMockProvider({ apiKey: "placeholder" }));
  const adapter = createMockProvider();
  for (const invalid of [{ cursor: "-1" }, { cursor: "" }, { limit: 0 }]) {
    const page = await adapter.searchPage(query, { ...context, ...invalid });
    assert.equal(page.errors[0].code, "invalid-request");
  }
  assert.equal(
    (await adapter.searchPage(query, { ...context, limit: 1 })).opportunities
      .length,
    1,
  );
  assert.deepEqual(
    (await adapter.searchPage({ ...query, text: "no match" }, context))
      .opportunities,
    [],
  );
  await assert.rejects(
    adapter.searchPage(query, { ...context, signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
});
