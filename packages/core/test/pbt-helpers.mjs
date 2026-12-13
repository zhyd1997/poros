import fc from "fast-check";

export const DEFAULT_PBT_SEED = 20260500;
export const DEFAULT_PBT_RUNS = Number(process.env.POROS_PBT_RUNS ?? 60);

export function resolvePbtSeed(offset = 0) {
  const raw = process.env.POROS_PBT_SEED;
  if (!raw) return DEFAULT_PBT_SEED + offset;
  if (raw === "random") return Math.floor(Math.random() * 2_147_483_647);
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed + offset : DEFAULT_PBT_SEED + offset;
}

export async function assertAsyncProperty(property, options = {}) {
  const seed = options.seed ?? resolvePbtSeed(options.seedOffset ?? 0);
  const numRuns = options.numRuns ?? DEFAULT_PBT_RUNS;
  try {
    await fc.assert(property, {
      seed,
      numRuns,
      endOnFailure: false,
      ...options.fcOptions,
    });
  } catch (err) {
    const replayHint = `\n[PBT Replay] Re-run with POROS_PBT_SEED=${seed} POROS_PBT_RUNS=${numRuns}`;
    if (err instanceof Error) {
      err.message = `${err.message}${replayHint}`;
    }
    throw err;
  }
}

export function assertSyncProperty(property, options = {}) {
  const seed = options.seed ?? resolvePbtSeed(options.seedOffset ?? 0);
  const numRuns = options.numRuns ?? DEFAULT_PBT_RUNS;
  try {
    fc.assert(property, {
      seed,
      numRuns,
      endOnFailure: false,
      ...options.fcOptions,
    });
  } catch (err) {
    const replayHint = `\n[PBT Replay] Re-run with POROS_PBT_SEED=${seed} POROS_PBT_RUNS=${numRuns}`;
    if (err instanceof Error) {
      err.message = `${err.message}${replayHint}`;
    }
    throw err;
  }
}

/**
 * Deterministic virtual clock for scheduler property-based tests.
 * Zero real wall-clock timers; advances virtual time in exact scheduled order.
 */
export function createDeterministicClock(
  initialEpochMs = Date.parse("2026-12-10T12:00:00.000Z"),
  randomValue = 0.25,
) {
  let mono = 0;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => initialEpochMs + mono,
    monotonic: () => mono,
    random: () => randomValue,
    schedule(callback, ms) {
      const id = nextId++;
      const delayMs = Math.max(0, Number.isFinite(ms) ? ms : 0);
      timers.set(id, { at: mono + delayMs, callback });
      return () => {
        timers.delete(id);
      };
    },
    pendingCount: () => timers.size,
    async driveUntilSettled(promise, maxTicks = 500) {
      let settled = false;
      let result;
      let failure;
      let hasFailure = false;
      promise.then(
        (val) => {
          settled = true;
          result = val;
        },
        (err) => {
          settled = true;
          hasFailure = true;
          failure = err;
        },
      );

      for (let tick = 0; tick < maxTicks && !settled; tick++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (settled) break;
        if (timers.size === 0) continue;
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
        entry.callback();
      }
      if (!settled) {
        throw new Error(
          `Deterministic clock did not settle within ${maxTicks} ticks (pending timers: ${timers.size}, mono=${mono})`,
        );
      }
      if (hasFailure) throw failure;
      return result;
    },
  };
}

export const emptyUsage = (requests = 1) => ({
  requests,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
});

export function makeSyntheticJob(provider, id, overrides = {}) {
  const url = overrides.url ?? `https://boards.greenhouse.io/acme/jobs/${id}`;
  return {
    title: overrides.title ?? `Software Engineer ${id}`,
    company: "company" in overrides ? overrides.company : "Acme Inc.",
    excerpt:
      "excerpt" in overrides
        ? overrides.excerpt
        : `Build distributed TypeScript services (${id})`,
    locations: "locations" in overrides ? overrides.locations : ["Remote"],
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
    applicationUrl:
      "applicationUrl" in overrides ? overrides.applicationUrl : url,
    visaSponsorship:
      "visaSponsorship" in overrides ? overrides.visaSponsorship : null,
    timezones: "timezones" in overrides ? overrides.timezones : null,
    seniority: "seniority" in overrides ? overrides.seniority : "senior",
    language: "language" in overrides ? overrides.language : "en",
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
        url,
        retrievedAt: "2026-12-10T12:00:00.000Z",
        evidence: overrides.evidence ?? [],
      },
    ],
  };
}

export const arbTrackingParam = fc.constantFrom(
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "gclid",
  "fbclid",
  "gh_src",
  "lever-origin",
  "ref",
  "_ga",
);

export const arbFunctionalParam = fc.constantFrom(
  "gh_jid",
  "jobId",
  "dept",
  "team",
  "office",
  "lang",
  "req",
);

export const arbParamValue = fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/);

export const arbFieldState = fc.constantFrom(
  "confirmed",
  "inferred",
  "unknown",
  "conflicting",
);
