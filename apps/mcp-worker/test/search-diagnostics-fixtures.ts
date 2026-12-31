export const SENTINEL_QUERY = "SENTINEL_WORKER_QUERY_22cd";
export const SENTINEL_URL = "https://jobs.example.com/sentinel-path";

export function createSearchUsage() {
  return {
    requests: 1,
    retries: 0,
    modelInvocations: 0,
    inputTokens: null,
    outputTokens: null,
    reportedCost: null,
    estimatedCost: null,
  };
}

export function createSearchOpportunity(params: {
  title: string;
  applicationUrl: string;
  postingId: string;
}) {
  return {
    title: params.title,
    language: "en",
    company: "Synthetic Labs",
    excerpt: "Remote TypeScript role.",
    locations: ["Remote"],
    remoteEligible: true,
    geoRestrictions: null,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-12-05T12:00:00Z",
    updatedAt: null,
    applicationUrl: params.applicationUrl,
    visaSponsorship: null,
    timezones: ["UTC+0"],
    workingHourOverlap: null,
    seniority: "senior",
    fieldStates: {
      remoteEligible: "confirmed",
      candidateClassification: "confirmed",
    },
    sources: [
      {
        provider: "mock",
        url: params.applicationUrl,
        postingId: params.postingId,
        retrievedAt: "2026-12-06T00:00:00Z",
        evidence: [
          {
            field: "remoteEligible",
            excerpt: "Remote",
            status: "confirmed",
          },
        ],
      },
    ],
  };
}

export function createSearchGatewayResponse(params: {
  requestId: string;
  opportunities: ReturnType<typeof createSearchOpportunity>[];
  nextCursor?: string | null;
  errors?: Array<{
    provider: string;
    code: string;
    message: string;
    retryable: boolean;
  }>;
  durationMs?: number;
}) {
  return new Response(
    JSON.stringify({
      requestId: params.requestId,
      provider: "mock",
      operation: "search",
      data: {
        opportunities: params.opportunities,
        nextCursor: params.nextCursor ?? null,
        errors: params.errors ?? [],
        usage: createSearchUsage(),
      },
      metadata: { durationMs: params.durationMs ?? 8, quotaUnits: 1 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

export function createManySearchOpportunities(count: number) {
  return Array.from({ length: count }, (_, index) =>
    createSearchOpportunity({
      title: `Role ${index} ${SENTINEL_QUERY}`,
      applicationUrl: `${SENTINEL_URL}/${index}`,
      postingId: `mock-${index}`,
    }),
  );
}
