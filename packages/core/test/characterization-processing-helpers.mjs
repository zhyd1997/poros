export function makeJob(overrides = {}) {
  const provider = overrides.provider ?? "prov-a";
  const postingId = "postingId" in overrides ? overrides.postingId : "req-1";
  const url = overrides.url ?? "https://boards.greenhouse.io/acme/jobs/12345";
  return {
    title: overrides.title ?? "Senior TypeScript Engineer",
    company: "company" in overrides ? overrides.company : "Acme Inc.",
    excerpt:
      "excerpt" in overrides ? overrides.excerpt : "Build reliable systems",
    locations:
      "locations" in overrides ? overrides.locations : ["Berlin, Germany"],
    remoteEligible:
      "remoteEligible" in overrides ? overrides.remoteEligible : true,
    employmentTypes:
      "employmentTypes" in overrides
        ? overrides.employmentTypes
        : ["full-time"],
    salary: "salary" in overrides ? overrides.salary : null,
    requiredSkills:
      "requiredSkills" in overrides ? overrides.requiredSkills : ["TypeScript"],
    publishedAt:
      "publishedAt" in overrides
        ? overrides.publishedAt
        : "2026-12-09T12:00:00.000Z",
    updatedAt: "updatedAt" in overrides ? overrides.updatedAt : undefined,
    applicationUrl:
      "applicationUrl" in overrides ? overrides.applicationUrl : url,
    visaSponsorship:
      "visaSponsorship" in overrides ? overrides.visaSponsorship : null,
    timezones: "timezones" in overrides ? overrides.timezones : null,
    workingHourOverlap:
      "workingHourOverlap" in overrides
        ? overrides.workingHourOverlap
        : undefined,
    seniority: "seniority" in overrides ? overrides.seniority : "senior",
    language: "language" in overrides ? overrides.language : "en",
    geoRestrictions:
      "geoRestrictions" in overrides ? overrides.geoRestrictions : undefined,
    ...(overrides.fieldStates ? { fieldStates: overrides.fieldStates } : {}),
    ...(overrides.listingAvailability
      ? { listingAvailability: overrides.listingAvailability }
      : {}),
    sources: overrides.sources ?? [
      {
        provider,
        postingId,
        url,
        retrievedAt: "2026-12-10T12:00:00.000Z",
        evidence: overrides.evidence ?? [],
      },
    ],
  };
}
