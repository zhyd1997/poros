import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  createGreenhouseProvider,
  createHeadcountLabsProvider,
  createJobPostingsProvider,
  createJoboProvider,
  environmentCredentialResolver,
} from "@workspace/providers";
import { containsSecret } from "../dist/http.js";
import { baseCtx, load, now, sentinel } from "./providers-contract-helpers.mjs";

test("Greenhouse maps verified requisition_id conservatively, ignores sentinels, and never substitutes internal_job_id", async () => {
  const provider = createGreenhouseProvider(
    { boards: ["synthetic"] },
    {
      now,
      fetch: async () =>
        Response.json({
          jobs: [
            {
              id: 101,
              internal_job_id: 9001,
              requisition_id: "  R123  ",
              company_name: "Synthetic Systems",
              title: "Senior Systems Engineer",
              location: { name: "London" },
              absolute_url: "https://boards.greenhouse.io/synthetic/jobs/101",
            },
            {
              id: 102,
              internal_job_id: 9002,
              requisition_id: "0050",
              company_name: "Synthetic Systems",
              title: "Senior Systems Engineer",
              location: { name: "London" },
              absolute_url: "https://boards.greenhouse.io/synthetic/jobs/102",
            },
            {
              id: 103,
              internal_job_id: 9003,
              requisition_id: "N/A",
              company_name: "Synthetic Systems",
              title: "Senior Systems Engineer",
              location: { name: "London" },
              absolute_url: "https://boards.greenhouse.io/synthetic/jobs/103",
            },
            {
              id: 104,
              internal_job_id: 9004,
              title: "Senior Systems Engineer",
              location: { name: "London" },
              absolute_url: "https://boards.greenhouse.io/synthetic/jobs/104",
            },
          ],
        }),
    },
  );

  const page = await provider.searchPage(
    { text: "Systems Engineer", filters: {} },
    baseCtx,
  );
  assert.equal(page.errors.length, 0);
  assert.equal(page.opportunities.length, 4);
  assert.equal(page.opportunities[0].sources[0].employerRequisitionId, "R123");
  assert.equal(page.opportunities[1].sources[0].employerRequisitionId, "0050");
  assert.equal(
    page.opportunities[2].sources[0].employerRequisitionId,
    undefined,
  );
  assert.equal(
    page.opportunities[3].sources[0].employerRequisitionId,
    undefined,
  );
});

test("Greenhouse requisition_id deduplicates cross-provider in SearchEngine only when employer identity is confirmed", async () => {
  const gh = createGreenhouseProvider(
    { boards: ["synthetic"] },
    {
      now,
      fetch: async () =>
        Response.json({
          jobs: [
            {
              id: 201,
              internal_job_id: 8001,
              requisition_id: "R123",
              company_name: "Synthetic Systems",
              title: "Senior Systems Engineer",
              location: { name: "London" },
              absolute_url: "https://boards.greenhouse.io/synthetic/jobs/201",
            },
            {
              id: 202,
              internal_job_id: 8002,
              requisition_id: "R124",
              company_name: "Synthetic Systems",
              title: "Senior Systems Engineer",
              location: { name: "London" },
              absolute_url: "https://boards.greenhouse.io/synthetic/jobs/202",
            },
          ],
        }),
    },
  );

  const registry = new ProviderRegistry();
  registry.register(gh);
  registry.register({
    id: "career-feed",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      return {
        opportunities: [
          {
            title: "Senior Systems Engineer",
            language: "en",
            company: "Synthetic Systems Ltd.",
            excerpt: "Cross-domain corporate career portal listing.",
            locations: ["London, London, City of, United Kingdom"],
            remoteEligible: null,
            geoRestrictions: null,
            employmentTypes: ["full-time"],
            salary: null,
            requiredSkills: null,
            publishedAt: null,
            updatedAt: null,
            applicationUrl: "https://careers.synthetic.example/jobs/cf-900",
            visaSponsorship: null,
            timezones: null,
            workingHourOverlap: null,
            seniority: null,
            sources: [
              {
                provider: "career-feed",
                postingId: "cf-900",
                employerRequisitionId: "R123",
                url: "https://careers.synthetic.example/jobs/cf-900",
                retrievedAt: now().toISOString(),
                evidence: [],
              },
            ],
          },
        ],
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

  const res = await new SearchEngine(registry).search(
    { query: "Systems Engineer" },
    { providers: ["greenhouse", "career-feed"] },
  );
  assert.equal(res.metadata.counts.unique, 2);
  const merged = res.opportunities.find((o) => o.job.sources.length === 2);
  assert.ok(merged);
  assert.deepEqual(merged.job.sources.map((s) => s.provider).sort(), [
    "career-feed",
    "greenhouse",
  ]);
});

test("aggregator ATS posting IDs are not mis-mapped to employerRequisitionId and containsSecret checks employerRequisitionId", async () => {
  const deps = {
    now,
    resolveCredential: environmentCredentialResolver({
      JOBO_API_KEY: sentinel,
      HEADCOUNTLABS_API_KEY: sentinel,
      JOBPOSTINGS_API_KEY: sentinel,
    }),
  };
  const [joboPage, hclPage, jpPage] = await Promise.all([
    createJoboProvider(
      {},
      { ...deps, fetch: async () => Response.json(load("jobo")) },
    ).searchPage({ text: "Engineer", filters: {} }, baseCtx),
    createHeadcountLabsProvider(
      {},
      { ...deps, fetch: async () => Response.json(load("headcount-labs")) },
    ).searchPage({ text: "Engineer", filters: {} }, baseCtx),
    createJobPostingsProvider(
      {},
      { ...deps, fetch: async () => Response.json(load("jobpostings")) },
    ).searchPage({ text: "Engineer", filters: {} }, baseCtx),
  ]);

  for (const page of [joboPage, hclPage, jpPage]) {
    assert.equal(
      page.opportunities[0].sources[0].employerRequisitionId,
      undefined,
    );
  }

  const sampleJob = structuredClone(joboPage.opportunities[0]);
  assert.equal(containsSecret(sampleJob, sentinel), false);
  sampleJob.sources[0].employerRequisitionId = `REQ-${sentinel}`;
  assert.equal(containsSecret(sampleJob, sentinel), true);
});

test("Greenhouse omits malformed optional identifiers without losing the posting", async () => {
  const ids = [
    "R\u0000123",
    "R\n123",
    "\tR123",
    "R123\r",
    "x".repeat(129),
    123,
    {},
    "  Ｒ-００７/Ａ  ",
  ];
  const provider = createGreenhouseProvider(
    { boards: ["synthetic"] },
    {
      now,
      fetch: async () =>
        Response.json({
          jobs: ids.map((requisition_id, i) => ({
            id: i + 1,
            internal_job_id: 100 + i,
            requisition_id,
            title: "Engineer",
            absolute_url:
              "https://boards.greenhouse.io/synthetic/jobs/" + (i + 1),
          })),
        }),
    },
  );
  const page = await provider.searchPage(
    { text: "Engineer", filters: {} },
    baseCtx,
  );
  assert.deepEqual(
    page.opportunities.map((j) => j.sources[0].employerRequisitionId),
    [...Array(7).fill(undefined), "R-007/A"],
  );
  assert.deepEqual(page.errors, []);
});
