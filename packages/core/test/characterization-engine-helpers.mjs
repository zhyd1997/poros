export const emptyUsage = () => ({
  requests: 1,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
});

export function createVirtualClock(
  initialNow = Date.parse("2026-12-10T12:00:00.000Z"),
) {
  let mono = 0;
  let nextId = 1;
  const timers = new Map();
  let randomValue = 0.5;
  return {
    now: () => initialNow + mono,
    monotonic: () => mono,
    random: () => randomValue,
    setRandom(val) {
      randomValue = val;
    },
    schedule(cb, ms) {
      const id = nextId++;
      const at = mono + Math.max(0, ms);
      timers.set(id, { at, cb });
      return () => {
        timers.delete(id);
      };
    },
    async flush(stepLimit = 100) {
      for (let step = 0; step < stepLimit; step++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (timers.size === 0) break;
        let earliestId = null;
        let earliestAt = Infinity;
        for (const [id, entry] of timers) {
          if (entry.at < earliestAt) {
            earliestAt = entry.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId);
        timers.delete(earliestId);
        mono = Math.max(mono, entry.at);
        entry.cb();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

export function makeOpportunity(provider, id, overrides = {}) {
  return {
    title: overrides.title ?? `Engineer ${id}`,
    company: overrides.company ?? "Acme",
    excerpt: overrides.excerpt ?? `Role ${id}`,
    locations: overrides.locations ?? ["Remote"],
    remoteEligible: overrides.remoteEligible ?? true,
    employmentTypes: overrides.employmentTypes ?? ["full-time"],
    salary: overrides.salary ?? null,
    requiredSkills: overrides.requiredSkills ?? ["TypeScript"],
    publishedAt:
      "publishedAt" in overrides
        ? overrides.publishedAt
        : "2026-12-09T12:00:00.000Z",
    applicationUrl:
      "applicationUrl" in overrides
        ? overrides.applicationUrl
        : `https://boards.greenhouse.io/acme/jobs/${id}`,
    visaSponsorship: overrides.visaSponsorship ?? null,
    timezones: overrides.timezones ?? null,
    seniority: overrides.seniority ?? "senior",
    language: overrides.language ?? "en",
    ...(overrides.fieldStates ? { fieldStates: overrides.fieldStates } : {}),
    ...(overrides.publishedWindow
      ? { publishedWindow: overrides.publishedWindow }
      : {}),
    ...(overrides.listingAvailability
      ? { listingAvailability: overrides.listingAvailability }
      : {}),
    sources: overrides.sources ?? [
      {
        provider,
        postingId: String(id),
        url: `https://boards.greenhouse.io/acme/jobs/${id}`,
        retrievedAt: "2026-12-10T12:00:00.000Z",
        evidence: [],
      },
    ],
  };
}
