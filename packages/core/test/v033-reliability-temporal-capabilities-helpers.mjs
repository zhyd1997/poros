export function manualClock(startMs = Date.parse("2026-12-07T12:00:00.000Z")) {
  let now = startMs;
  let monotonic = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    monotonic: () => monotonic,
    random: () => 0,
    schedule(cb, ms) {
      const id = nextId++;
      timers.set(id, { at: monotonic + Math.max(0, ms), cb });
      return () => timers.delete(id);
    },
    advance(ms) {
      const target = monotonic + ms;
      while (true) {
        let earliestId = null;
        let earliestAt = Infinity;
        for (const [id, entry] of timers) {
          if (entry.at <= target && entry.at < earliestAt) {
            earliestAt = entry.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId);
        timers.delete(earliestId);
        now += earliestAt - monotonic;
        monotonic = earliestAt;
        entry.cb();
      }
      now += target - monotonic;
      monotonic = target;
    },
  };
}

export function makeJob(overrides = {}) {
  return {
    title: "Senior TypeScript Engineer",
    language: "en",
    company: "Acme Labs",
    excerpt: "Remote TypeScript engineering role.",
    locations: ["Remote"],
    remoteEligible: true,
    geoRestrictions: null,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-12-07T06:00:00.000Z",
    updatedAt: null,
    applicationUrl: "https://jobs.example.com/roles/1",
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: "senior",
    sources: [
      {
        provider: "jobo",
        url: "https://jobs.example.com/roles/1",
        postingId: "role-1",
        retrievedAt: "2026-12-07T12:00:00.000Z",
        evidence: [],
      },
    ],
    ...overrides,
  };
}
