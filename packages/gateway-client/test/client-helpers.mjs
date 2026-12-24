import { jobOpportunitySchema } from "@workspace/core";

export const TOKEN = "pgw_test_token_0123456789abcdef";

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

export function sampleJob(provider = "exa", id = "1") {
  return jobOpportunitySchema.parse({
    title: "Senior Frontend Engineer",
    company: "Poros",
    excerpt: "Short excerpt",
    locations: ["Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-01-01T00:00:00Z",
    applicationUrl: "https://example.invalid/jobs/" + id,
    visaSponsorship: null,
    timezones: null,
    seniority: "senior",
    sources: [
      {
        provider,
        url: "https://example.invalid/jobs/" + id,
        postingId: id,
        retrievedAt: "2026-01-01T00:00:00Z",
        evidence: [],
      },
    ],
  });
}
