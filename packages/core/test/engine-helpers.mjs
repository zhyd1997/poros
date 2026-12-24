import { ProviderRegistry, SearchEngine } from "@workspace/core";

export const usage = {
  requests: 1,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
};
export const page = (opportunities = [], nextCursor = null, errors = []) => ({
  opportunities,
  nextCursor,
  errors,
  usage,
});
export function job(provider, id, fields = {}) {
  return {
    title: "Engineer",
    company: "Acme",
    excerpt: "React role",
    locations: ["London"],
    remoteEligible: true,
    employmentTypes: ["contract"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-06-01T00:00:00Z",
    applicationUrl: null,
    visaSponsorship: null,
    timezones: ["Europe/London"],
    seniority: "senior",
    sources: [
      {
        provider,
        postingId: id,
        url: "https://example.org/jobs/" + id,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
    ...fields,
  };
}
export function setup(providers, time, expanders) {
  const registry = new ProviderRegistry();
  for (const [id, searchPage] of Object.entries(providers))
    registry.register({
      id,
      searchPage,
      capabilities: { pagination: true, filters: ["remote"] },
    });
  return new SearchEngine(registry, time, expanders);
}
export const run = (
  engine,
  providers,
  policy = {},
  filters = {},
  preferences = {},
) =>
  engine.search(
    { query: "Engineer", filters, preferences },
    { providers, policy },
  );
export const deferred = () => Promise.withResolvers();
export const tick = () => new Promise((resolve) => setImmediate(resolve));
export function manualClock() {
  let now = 0;
  const timers = new Map();
  return {
    now: () => Date.parse("2026-06-02T00:00:00Z") + now,
    monotonic: () => now,
    schedule(callback, ms) {
      const key = Symbol();
      timers.set(key, { at: now + ms, callback });
      return () => timers.delete(key);
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await tick();
        const entry = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!entry || entry[1].at > end) break;
        now = entry[1].at;
        timers.delete(entry[0]);
        entry[1].callback();
      }
      now = end;
      await tick();
    },
  };
}

export const limited = {
  provider: "a",
  code: "rate-limited",
  retryable: true,
  retryAfterMs: 500,
  message: "secret diagnostic",
};

export const selection = { provider: "fixture", model: "chosen-model" };
