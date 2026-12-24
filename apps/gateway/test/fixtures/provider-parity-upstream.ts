import { expect } from "vitest";
import {
  createExaProvider,
  createFirecrawlProvider,
  createGreenhouseProvider,
  createHeadcountLabsProvider,
  createJoboProvider,
  createJobPostingsProvider,
  createJobsPipeProvider,
  createMockProvider,
  createSerpApiProvider,
  createTheirStackProvider,
} from "@workspace/providers";
import { jsonRes } from "../provider-parity-helpers.js";

export function createParityUpstreamFetch(): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const headers = new Headers(init?.headers);

    if (url === "https://api.exa.ai/search") {
      expect(headers.get("x-api-key")).toBe("exa_key_0001");
      return jsonRes({
        results: [
          {
            title: "Exa TypeScript Engineer",
            url: "https://boards.greenhouse.io/exaco/jobs/1001",
            text:
              "Remote TypeScript role " + "pad ".repeat(600) + "DeepTokenExa",
          },
        ],
        costDollars: { total: 0.003 },
      });
    }

    if (url === "https://api.firecrawl.dev/v2/search") {
      expect(headers.get("authorization")).toBe("Bearer fc_key_0002");
      return jsonRes({
        success: true,
        data: {
          web: [
            {
              title: "Firecrawl TypeScript Engineer",
              url: "https://jobs.lever.co/fcco/550e8400-e29b-41d4-a716-446655440001",
              description:
                "Remote TypeScript role " + "pad ".repeat(600) + "DeepTokenFc",
            },
          ],
        },
      });
    }

    if (
      url.startsWith("https://boards-api.greenhouse.io/v1/boards/brokenboard/")
    ) {
      return new Response("board unavailable", { status: 503 });
    }
    if (
      url.startsWith("https://boards-api.greenhouse.io/v1/boards/goodboard/")
    ) {
      return jsonRes({
        jobs: [
          {
            id: 42,
            internal_job_id: 99,
            title: "Greenhouse TypeScript Engineer",
            company_name: "GoodBoard Inc",
            absolute_url: "https://boards.greenhouse.io/goodboard/jobs/42",
            location: { name: "Remote" },
            content: "<p>TypeScript distributed systems role.</p>",
            first_published: "2026-12-05T09:00:00Z",
            updated_at: "2026-12-05T10:00:00Z",
          },
        ],
      });
    }

    if (url.startsWith("https://api.headcountlabs.com/v1/jobs?")) {
      expect(headers.get("authorization")).toBe("Bearer hcl_key_0003");
      const cursor = new URL(url).searchParams.get("cursor");
      if (!cursor) {
        return jsonRes({
          data: [
            {
              job_id: "hcl-1",
              title: {
                state: "known",
                value: "Headcount TypeScript Engineer 1",
              },
              employer_name: { state: "known", value: "HCL Corp" },
              work_arrangement: { state: "known", value: "remote" },
              posted_at: { state: "known", value: "2026-12-05T08:00:00Z" },
              postings: [
                {
                  source: "ashby",
                  source_posting_id: "p1",
                  posting_url: {
                    state: "known",
                    value:
                      "https://jobs.ashbyhq.com/hcl/550e8400-e29b-41d4-a716-446655440010",
                  },
                },
              ],
            },
          ],
          next_cursor: "hcl-page-2",
        });
      }
      expect(cursor).toBe("hcl-page-2");
      return jsonRes({
        data: [
          {
            job_id: "hcl-2",
            title: {
              state: "known",
              value: "Headcount TypeScript Engineer 2",
            },
            employer_name: { state: "known", value: "HCL Corp" },
            work_arrangement: { state: "known", value: "remote" },
            postings: [
              {
                posting_url: {
                  state: "known",
                  value:
                    "https://jobs.ashbyhq.com/hcl/550e8400-e29b-41d4-a716-446655440011",
                },
              },
            ],
          },
        ],
        next_cursor: null,
      });
    }

    if (url === "https://connect.jobo.world/api/jobs/search") {
      expect(headers.get("x-api-key")).toBe("jobo_key_0004");
      return jsonRes({
        jobs: [
          {
            id: "jobo-1",
            title: "Jobo TypeScript Engineer",
            company: { name: "Jobo Co" },
            listing_url: "https://example.invalid/jobo/1",
            workplace_type: "remote",
            employment_type: "full-time",
            date_posted: "2026-12-04",
            description: "Build TypeScript APIs.",
          },
        ],
        total: 1,
      });
    }

    if (url.startsWith("https://api.jobpostingsapi.com/v1/jobs/search?")) {
      expect(headers.get("x-api-key")).toBe("jpapi_key_0005");
      return jsonRes({
        data: [
          {
            id: "jpapi-1",
            title: "JobPostings TypeScript Engineer",
            company: { name: "JPAPI Co" },
            url: "https://example.invalid/jpapi/1",
            work_arrangement: "remote",
            posted_at: "2026-12-04T12:00:00Z",
            description_snippet: "TypeScript platform role.",
          },
        ],
        meta: { has_more: false, next_cursor: null },
      });
    }

    if (url === "https://api.jobspipe.dev/v1/jobs/search") {
      expect(headers.get("authorization")).toBe("Bearer jpipe_key_0006");
      return jsonRes({
        data: [
          {
            id: "jpipe-1",
            job_title: "JobsPipe TypeScript Engineer",
            company: "JobsPipe Co",
            remote: true,
            final_url: "https://example.invalid/jpipe/1",
            date_posted: "2026-12-04",
            description: "TypeScript backend services.",
          },
        ],
        metadata: { next_cursor: null },
      });
    }
    if (url === "https://api.jobspipe.dev/v1/sandbox/jobs/search") {
      expect(headers.get("authorization")).toBeNull();
      return jsonRes({
        data: [
          {
            id: "jpipe-sandbox-1",
            job_title: "JobsPipe Sandbox Engineer",
            company: "Sandbox Co",
            remote: true,
            final_url: "https://example.invalid/jpipe-sandbox/1",
          },
        ],
        metadata: { next_cursor: null },
      });
    }

    if (url.startsWith("https://serpapi.com/search.json?")) {
      expect(new URL(url).searchParams.get("api_key")).toBe("serp_key_0007");
      return jsonRes({
        jobs_results: [
          {
            job_id: "serp-1",
            title: "SerpApi TypeScript Engineer",
            company_name: "Serp Co",
            location: "Anywhere",
            share_link: "https://example.invalid/serp/1",
            detected_extensions: { work_from_home: true },
            description: "Remote TypeScript engineering.",
          },
        ],
      });
    }

    if (url === "https://api.theirstack.com/v1/jobs/search") {
      expect(headers.get("authorization")).toBe("Bearer ts_key_0008");
      return jsonRes({
        data: [
          {
            id: 777,
            job_title: "TheirStack TypeScript Engineer",
            company: "TS Co",
            remote: true,
            final_url: "https://example.invalid/ts/777",
            date_posted: "2026-12-03",
            description: "TypeScript systems.",
          },
        ],
        metadata: { total_results: 1 },
      });
    }

    if (url === "https://api.openai.com/v1/chat/completions") {
      expect(headers.get("authorization")).toBe("Bearer openai_key_0009");
      return jsonRes({
        choices: [
          {
            message: {
              content: JSON.stringify({ queries: ["Frontend TypeScript"] }),
            },
          },
        ],
        usage: { prompt_tokens: 15, completion_tokens: 6 },
      });
    }

    return new Response("Not Found: " + url, { status: 404 });
  }) as typeof fetch;
}

export function parityProviderSpecs(deps: {
  fetch: typeof fetch;
  now: () => Date;
  resolveCredential: (name: string) => string | undefined;
}) {
  return [
    {
      id: "exa",
      direct: () => createExaProvider({ scopes: ["ats"] }, deps),
      options: { scopes: ["ats"] },
    },
    {
      id: "firecrawl",
      direct: () => createFirecrawlProvider({ scopes: ["ats"] }, deps),
      options: { scopes: ["ats"] },
    },
    {
      id: "greenhouse",
      direct: () =>
        createGreenhouseProvider(
          { boards: ["brokenboard", "goodboard"] },
          deps,
        ),
      options: { boards: ["brokenboard", "goodboard"] },
    },
    {
      id: "headcount-labs",
      direct: () => createHeadcountLabsProvider({}, deps),
    },
    { id: "jobo", direct: () => createJoboProvider({}, deps) },
    { id: "jobpostings", direct: () => createJobPostingsProvider({}, deps) },
    { id: "jobspipe", direct: () => createJobsPipeProvider({}, deps) },
    { id: "serpapi", direct: () => createSerpApiProvider({}, deps) },
    { id: "theirstack", direct: () => createTheirStackProvider({}, deps) },
    {
      id: "mock",
      direct: () => createMockProvider({ pageSize: 1 }),
      options: { pageSize: 1 },
    },
  ];
}
