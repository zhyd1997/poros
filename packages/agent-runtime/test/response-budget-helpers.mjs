export function makeOpportunity(index, overrides = {}) {
  const retrievedAt = "2026-12-06T00:00:00Z";
  return {
    job: {
      title: `Senior Engineer #${index}`,
      language: "en",
      company: `Company ${index}`,
      excerpt: `Role description for opportunity ${index}`,
      locations: ["Remote"],
      remoteEligible: true,
      geoRestrictions: null,
      employmentTypes: ["full-time"],
      salary: null,
      requiredSkills: ["TypeScript", "Node.js"],
      publishedAt: "2026-12-05T12:00:00Z",
      updatedAt: null,
      applicationUrl: `https://jobs.example.com/role/${index}`,
      visaSponsorship: null,
      timezones: ["UTC+0"],
      workingHourOverlap: null,
      seniority: "senior",
      fieldStates: {
        remoteEligible: "confirmed",
        visaSponsorship: "unknown",
      },
      sources: [
        {
          provider: "mock",
          url: `https://jobs.example.com/role/${index}`,
          postingId: `post-${index}`,
          retrievedAt,
          evidence: [
            {
              field: "remoteEligible",
              excerpt: `Evidence for opportunity ${index}`,
              status: "confirmed",
            },
          ],
        },
      ],
      ...overrides.job,
    },
    score: Number((1 - index * 0.05).toFixed(4)),
    matchStatus: overrides.matchStatus ?? "confirmed",
    ...(overrides.uncertainFields
      ? { uncertainFields: overrides.uncertainFields }
      : {}),
    contributions: [{ criterion: "queryRelevance", score: 0.9, weight: 0.35 }],
  };
}

export function makeSearchResult(opportunities, overrides = {}) {
  return {
    schemaVersion: 1,
    opportunities,
    metadata: {
      executionId: "exec-budget-test",
      status: overrides.status ?? "complete",
      providers: overrides.providers ?? [
        {
          provider: "mock",
          status: overrides.status === "failed" ? "failed" : "complete",
          latencyMs: 12,
          attempts: 1,
          retrieved: opportunities.length,
          valid: opportunities.length,
          stopReason: overrides.status === "failed" ? "error" : "exhausted",
          usage: {
            requests: 1,
            retries: 0,
            modelInvocations: 0,
            inputTokens: null,
            outputTokens: null,
            reportedCost: { amount: 0.01, currency: "USD" },
            estimatedCost: null,
          },
        },
      ],
      counts: {
        retrieved: opportunities.length,
        valid: opportunities.length,
        unique: opportunities.length,
        filteredOut: 0,
        returned: opportunities.length,
      },
      usage: {
        requests: 1,
        retries: 0,
        modelInvocations: 0,
        inputTokens: null,
        outputTokens: null,
        reportedCost: { amount: 0.01, currency: "USD" },
        estimatedCost: null,
      },
      ...overrides.metadata,
    },
    errors: overrides.errors ?? [],
  };
}
