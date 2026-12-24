import { jobOpportunitySchema } from "@workspace/core";

export function makeJob(overrides = {}) {
  return jobOpportunitySchema.parse({
    title: "Staff TypeScript Engineer",
    company: "Poros Labs",
    excerpt: "Build distributed search systems.",
    locations: ["Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-01-02T00:00:00Z",
    applicationUrl: "https://example.invalid/jobs/1",
    visaSponsorship: null,
    timezones: null,
    seniority: "senior",
    sources: [
      {
        provider: "exa",
        url: "https://example.invalid/jobs/1",
        postingId: "1",
        retrievedAt: "2026-01-02T00:00:00Z",
        evidence: [],
      },
    ],
    ...overrides,
  });
}
