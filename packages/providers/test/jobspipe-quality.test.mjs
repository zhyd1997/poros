import test from "node:test";
import assert from "node:assert/strict";
import {
  ProviderRegistry,
  SearchEngine,
  planFilterPushdown,
} from "@workspace/core";
import { createJobsPipeProvider } from "@workspace/providers";
async function search(options, filters, metadata = {}) {
  const registry = new ProviderRegistry(),
    bodies = [];
  registry.register(
    createJobsPipeProvider(
      { sandbox: true, ...options },
      {
        fetch: async (_, init) => {
          bodies.push(JSON.parse(init.body));
          return Response.json({
            metadata: bodies.length === 1 ? metadata : {},
            data: [
              {
                id: bodies.length,
                job_title: "Engineer",
                employment_type:
                  bodies.length === 1 ? "internship" : "temporary",
                final_url: "https://example.com/jobs/" + bodies.length,
              },
            ],
          });
        },
      },
    ),
  );
  const result = await new SearchEngine(registry).search(
    {
      query: "Engineer",
      filters,
      preferences: { seniority: "senior", skills: ["Go"], locations: ["CN"] },
    },
    { providers: ["jobspipe"] },
  );
  return { result, bodies };
}
test("JobsPipe explicit constraints and total stay stable across cursors", async () => {
  const { bodies, result } = await search(
    {
      countryCodes: ["SG"],
      seniorities: ["junior"],
      excludeTitles: ["VP"],
      excludeDescriptions: ["unpaid"],
      companyNames: ["Example"],
      partialCompanyNames: ["Exam"],
      includeTotalResults: true,
    },
    { employmentTypes: ["internship", "temporary"] },
    { total_results: 80, next_cursor: "more" },
  );
  assert.deepEqual(bodies[0], {
    job_country_code_or: ["SG"],
    job_seniority_or: ["junior"],
    job_title_not: ["VP"],
    description_not: ["unpaid"],
    company_name_or: ["Example"],
    company_name_partial_match_or: ["Exam"],
    include_total_results: true,
    employment_type_or: ["internship", "temporary"],
    job_title_or: ["Engineer"],
    limit: 25,
  });
  assert.deepEqual(bodies[1], { ...bodies[0], cursor: "more" });
  assert.equal(result.metadata.providers[0].upstreamTotal, 80);
  assert.equal(result.metadata.counts.returned, 2);
});
test("JobsPipe generic filters preserve recall and local keyword semantics", async () => {
  const capabilities = createJobsPipeProvider().capabilities;
  for (const unknownPolicy of ["include", "strict", "confirmed-only"]) {
    const filters = {
      unknownPolicy,
      employmentTypes: ["internship", "freelance"],
      geoRestrictions: ["CN"],
      locations: ["APAC", "Asia", "Europe", "Worldwide"],
      excludeKeywords: ["Go"],
      remote: true,
    };
    const { bodies, result } = await search({}, filters);
    assert.deepEqual(bodies, [
      {
        limit: 25,
        job_title_or: ["Engineer"],
        ...(unknownPolicy === "include" ? {} : { remote: true }),
      },
    ]);
    assert.equal(
      result.metadata.counts.returned,
      Number(unknownPolicy === "include"),
    );
    const plan = planFilterPushdown(filters, capabilities);
    assert.ok(plan.unsupportedLocalOnly.includes("employmentTypes"));
    assert.deepEqual(
      plan.withheldForRecall,
      unknownPolicy === "include" ? ["remote"] : [],
    );
  }
});
test("JobsPipe validates options and optional counts", async () => {
  for (const options of [
    { countryCodes: ["APAC"] },
    { countryCodes: ["EU"] },
    { seniorities: [" "] },
    { companyNames: [] },
    { includeTotalResults: 1 },
    { job_title_not: ["bad"] },
  ])
    assert.throws(() => createJobsPipeProvider(options));
  for (const total_results of [null, undefined, 0, -1, "80"]) {
    const { result } = await search(
      { includeTotalResults: true },
      {},
      { total_results },
    );
    assert.equal(
      result.metadata.providers[0].upstreamTotal,
      total_results === 0 ? 0 : undefined,
    );
    assert.equal(
      result.errors[0]?.code,
      total_results == null || total_results === 0
        ? undefined
        : "invalid-response",
    );
  }
});
