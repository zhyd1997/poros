export function makeFullJob(overrides = {}) {
  return {
    title: "Staff Platform Engineer",
    company: "Acme Corp",
    excerpt: "A".repeat(500),
    locations: ["San Francisco, US", "Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    seniority: "staff",
    language: "en",
    salary: { min: 180000, max: 240000, currency: "USD", period: "year" },
    publishedAt: "2026-12-01T12:00:00Z",
    publishedWindow: {
      earliest: "2026-12-01T00:00:00Z",
      latest: "2026-12-01T23:59:59Z",
      precision: "day",
      basis: "provider-timestamp",
    },
    listingAvailability: "open",
    geoRestrictions: ["US", "CA"],
    geoEligibility: {
      worldwide: false,
      allowedCountries: ["US", "CA"],
      excludedCountries: ["FR"],
      allowedRegions: ["US-CA"],
      exclusionsConfirmed: true,
    },
    visaSponsorship: true,
    timezones: ["UTC-8", "UTC-5"],
    workingHourOverlap: ["09:00-12:00 UTC"],
    applicationUrl:
      "https://jobs.example.test/role/42?utm_source=test&keep=1#frag",
    sources: Array.from({ length: 8 }, (_, idx) => ({
      provider: idx === 1 ? "mock" : `p${idx}`,
      url:
        idx === 1
          ? "https://jobs.example.test/role/42"
          : `https://p${idx}.example.test/${idx}`,
      postingId: idx === 1 ? "id-0" : `id-${idx}`,
      evidence: Array.from({ length: 6 }, () => ({
        field: "title",
        excerpt: "E".repeat(260),
        source: "provider",
        confidence: "high",
      })),
    })),
    fieldStates: {
      publishedAt: "confirmed",
      salary: "uncertain",
      locations: "conflicting",
      remoteEligible: "confirmed",
    },
    ...overrides,
  };
}

export function makeResult(jobOverrides = {}, itemOverrides = {}) {
  return {
    schemaVersion: 1,
    query: "engineer",
    opportunities: [
      {
        job: makeFullJob(jobOverrides),
        score: 0.91,
        matchStatus: "confirmed",
        temporalStatus: "fresh",
        uncertainFields: ["salary"],
        ...itemOverrides,
      },
    ],
    metadata: {
      status: "complete",
      providersQueried: ["mock"],
      providerExecutions: [],
      errors: [],
      warnings: [],
      totalCandidates: 1,
      totalMatched: 1,
      returnedCount: 1,
      truncated: false,
      elapsedMs: 1,
    },
  };
}
