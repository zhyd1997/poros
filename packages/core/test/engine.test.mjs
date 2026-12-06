import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";

const usage = {
  requests: 1,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
};
const page = (opportunities = [], nextCursor = null, errors = []) => ({
  opportunities,
  nextCursor,
  errors,
  usage,
});
function job(provider, id, fields = {}) {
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
function setup(providers, time, expanders) {
  const registry = new ProviderRegistry();
  for (const [id, searchPage] of Object.entries(providers))
    registry.register({
      id,
      searchPage,
      capabilities: { pagination: true, filters: ["remote"] },
    });
  return new SearchEngine(registry, time, expanders);
}
const run = (engine, providers, policy = {}, filters = {}, preferences = {}) =>
  engine.search(
    { query: "Engineer", filters, preferences },
    { providers, policy },
  );
const deferred = () => Promise.withResolvers();
const tick = () => new Promise((resolve) => setImmediate(resolve));
function manualClock() {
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
test("planning validates before dispatch, selects explicitly and pushes supported filters", async () => {
  let calls = 0;
  const engine = setup({
    a: () => {
      calls++;
      return page();
    },
  });
  const plan = engine.plan(
    { query: " eng ", filters: { remote: false, language: "en" } },
    { providers: ["a", "a"] },
  );
  assert.deepEqual(plan.providers, [
    { id: "a", queries: [{ text: "eng", filters: { remote: false } }] },
  ]);
  await assert.rejects(run(engine, []));
  await assert.rejects(run(engine, ["other"]));
  await assert.rejects(run(engine, ["a"], { retries: -1 }));
  assert.equal(calls, 0);
});
test("bounded FIFO page dispatch admits each provider before continuation", async () => {
  const gate = deferred();
  const calls = [];
  let active = 0,
    peak = 0;
  const adapter = (id) => async (_, ctx) => {
    calls.push([id, ctx.cursor]);
    active++;
    peak = Math.max(peak, active);
    if (!ctx.cursor) await gate.promise;
    active--;
    return page([], id === "a" && !ctx.cursor ? "2" : null);
  };
  const search = run(
    setup({ c: adapter("c"), b: adapter("b"), a: adapter("a") }),
    ["c", "a", "b"],
    { concurrency: 2 },
  );
  await tick();
  assert.deepEqual(calls, [
    ["a", null],
    ["b", null],
  ]);
  gate.resolve();
  const result = await search;
  assert.deepEqual(calls, [
    ["a", null],
    ["b", null],
    ["c", null],
    ["a", "2"],
  ]);
  assert.equal(peak, 2);
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.metadata.usage.requests, 4);
});
test("deadline detaches an uncooperative adapter and preserves earlier pages", async () => {
  const time = manualClock();
  let hangingSignal;
  const engine = setup(
    {
      a: (_, ctx) => {
        if (!ctx.cursor) return page([job("a", "1")], "2");
        hangingSignal = ctx.signal;
        return new Promise(() => {});
      },
      b: () => page(),
    },
    time,
  );
  const result = run(engine, ["a", "b"], { deadlineMs: 50, timeoutMs: 500 });
  await time.advance(50);
  const outcome = await result;
  assert.equal(hangingSignal.aborted, true);
  assert.equal(outcome.metadata.status, "partial");
  assert.equal(outcome.opportunities.length, 1);
  assert.equal(outcome.metadata.providers[0].stopReason, "deadline");
});
const limited = {
  provider: "a",
  code: "rate-limited",
  retryable: true,
  retryAfterMs: 500,
  message: "secret diagnostic",
};
test("rate-limit backoff honors retry-after and counts attempts and usage", async () => {
  const time = manualClock();
  let calls = 0;
  const engine = setup(
    {
      a: () =>
        ++calls === 1 ? page([], null, [limited]) : page([job("a", "1")]),
    },
    time,
  );
  const pending = run(engine, ["a"]);
  await time.advance(499);
  assert.equal(calls, 1);
  await time.advance(1);
  const result = await pending;
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.metadata.providers[0].attempts, 2);
  assert.equal(result.metadata.usage.requests, 2);
  assert.equal(result.metadata.usage.retries, 1);
});
test("cancellation during backoff prevents retry and redacts failure details", async () => {
  const time = manualClock();
  const controller = new AbortController();
  let calls = 0;
  const engine = setup(
    {
      a: () => {
        calls++;
        return page([], null, [limited]);
      },
    },
    time,
  );
  const pending = engine.search(
    { query: "x" },
    { providers: ["a"], signal: controller.signal },
  );
  await tick();
  controller.abort("secret");
  const result = await pending;
  assert.equal(result.metadata.providers[0].stopReason, "cancelled");
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("non-cooperative attempt times out; independent success and invalid rows survive", async () => {
  const time = manualClock();
  const request = run(
    setup(
      { a: () => new Promise(() => {}), b: () => page([null, job("b", "2")]) },
      time,
    ),
    ["a", "b"],
    { timeoutMs: 20, retries: 0 },
  );
  await time.advance(20);
  const result = await request;
  assert.equal(result.metadata.status, "partial");
  assert.deepEqual(
    result.errors.map((e) => e.code),
    ["timeout", "invalid-response"],
  );
  assert.equal(result.metadata.counts.retrieved, 2);
  assert.equal(result.metadata.counts.valid, 1);
});
test("budget, repeated cursors, exceptions and invalid envelopes terminate independently", async () => {
  const engine = setup({
    a: () => page([], "next"),
    b: () => page([], "next"),
    c: () => {
      throw Error("secret");
    },
    d: () => ({}),
  });
  const result = await run(engine, ["a", "b", "c", "d"], {
    providerBudgets: { a: 1 },
    retries: 0,
  });
  assert.deepEqual(
    result.metadata.providers.map((p) => p.stopReason),
    ["budget", "repeated-cursor", "error", "error"],
  );
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("merges canonical posting URLs, keeps separate IDs and records conflicting eligibility", async () => {
  const a = job("a", "1", {
    applicationUrl: "https://acme.org/jobs/55?utm_source=x#apply",
  });
  const b = job("b", "other", {
    remoteEligible: false,
    applicationUrl: "https://acme.org/jobs/55",
  });
  const c = job("a", "2");
  const engine = setup({ a: () => page([a, c]), b: () => page([b]) });
  const result = await run(engine, ["b", "a"]);
  assert.equal(result.metadata.counts.unique, 2);
  const merged = result.opportunities.find(
    (entry) => entry.job.sources.length === 2,
  );
  assert.equal(merged.job.remoteEligible, null);
  assert.equal(
    (await run(engine, ["a", "b"], {}, { remote: true })).opportunities.length,
    1,
  );
});
test("hard filters and equal-weight explanations use the reference instant", async () => {
  const time = manualClock();
  const a = job("a", "1", { language: "en" });
  const b = job("a", "2", {
    language: "en",
    requiredSkills: null,
    timezones: ["America/New_York"],
  });
  const engine = setup({ a: () => page([b, a, job("a", "3")]) }, time);
  const result = await run(
    engine,
    ["a"],
    { maxResults: 1 },
    {
      language: "en",
      employmentTypes: ["contract"],
      locations: ["london"],
      publishedFrom: "2026-05-31T20:00:00-04:00",
      includeKeywords: ["react"],
      excludeKeywords: ["unpaid"],
    },
    {
      skills: ["TypeScript", "Rust"],
      preferRecent: true,
      timezones: ["Europe/London"],
    },
  );
  assert.deepEqual(result.metadata.counts, {
    retrieved: 3,
    valid: 3,
    unique: 3,
    filteredOut: 1,
    returned: 1,
  });
  const [top] = result.opportunities;
  assert.equal(top.job.sources[0].postingId, "1");
  assert.deepEqual(
    top.contributions.map((c) => c.score),
    [0.5, 1, 1 - 1 / 30],
  );
});
test("completion order cannot change ranking, provenance, or cost aggregation", async () => {
  async function ordered(last) {
    const gate = deferred();
    const adapter = (id) => async () => {
      if (id === last) await gate.promise;
      return {
        ...page([job(id, id)]),
        usage: { ...usage, reportedCost: { currency: "USD", amount: 0.5 } },
      };
    };
    const pending = run(setup({ a: adapter("a"), b: adapter("b") }), [
      "b",
      "a",
    ]);
    await tick();
    gate.resolve();
    return pending;
  }
  const a = await ordered("a"),
    b = await ordered("b");
  assert.deepEqual(a.opportunities, b.opportunities);
  assert.deepEqual(a.metadata.usage.reportedCost, {
    amount: 1,
    currency: "USD",
  });
  assert.equal(a.metadata.usage.estimatedCost, null);
});

test("a retry delay beyond the deadline and a pre-aborted search make no extra calls", async () => {
  const time = manualClock();
  let calls = 0;
  const engine = setup(
    {
      a: () => {
        calls++;
        return page([], null, [limited]);
      },
    },
    time,
  );
  const first = await run(engine, ["a"], { deadlineMs: 400 });
  assert.equal(first.metadata.providers[0].stopReason, "deadline");
  const second = await engine.search(
    { query: "x" },
    { providers: ["a"], signal: AbortSignal.abort() },
  );
  assert.equal(second.metadata.providers[0].attempts, 0);
  assert.equal(second.metadata.status, "failed");
  assert.equal(calls, 1);
});
test("distinct requisitions sharing an application URL survive, costs with mixed currencies remain unknown", async () => {
  const common = { applicationUrl: "https://example.org/jobs/shared" };
  const engine = setup({
    a: () => ({
      ...page([job("a", "x", common), job("a", "y", common)]),
      usage: { ...usage, reportedCost: { currency: "USD", amount: 2 } },
    }),
    b: () => ({
      ...page(),
      usage: { ...usage, reportedCost: { currency: "EUR", amount: 1 } },
    }),
  });
  const result = await run(engine, ["a", "b"]);
  assert.equal(result.metadata.counts.unique, 2);
  assert.equal(result.metadata.usage.reportedCost, null);
});

const selection = { provider: "fixture", model: "chosen-model" };
test("expansion is opt-in; planning validates selection and makes zero model calls", async () => {
  let calls = 0;
  const adapter = {
    id: "fixture",
    async expand() {
      calls++;
      return { queries: [] };
    },
  };
  const engine = setup({ a: () => page() }, undefined, [adapter]);
  const request = { query: "Frontend" },
    options = { providers: ["a"] };
  assert.deepEqual(
    engine.plan(request, { ...options, llm: selection }).llm,
    selection,
  );
  assert.throws(
    () => setup({}, undefined, [adapter, adapter]),
    /Duplicate query expander/,
  );
  await assert.rejects(
    engine.search(request, {
      ...options,
      llm: { ...selection, provider: "unknown" },
    }),
    /Unknown query expander/,
  );
  await assert.rejects(
    engine.search(request, { ...options, llm: { ...selection, model: " " } }),
  );
  const baseline = await engine.search(request, options);
  assert.equal(calls, 0);
  assert.equal(baseline.metadata.usage.modelInvocations, 0);
  assert.equal(baseline.metadata.expansion, undefined);
});
test("one expansion serves several providers; filters, cursor state and attempt budgets survive query changes", async () => {
  const dispatched = { a: [], b: [] };
  const makeProvider =
    (id) =>
    (q, { cursor }) => {
      dispatched[id].push([q.text, cursor, q.filters]);
      return page(!cursor ? [job(id, q.text)] : [], cursor ? null : "next");
    };
  let calls = 0;
  const engine = setup(
    { a: makeProvider("a"), b: makeProvider("b") },
    undefined,
    [
      {
        id: "fixture",
        async expand(query, context) {
          calls++;
          assert.equal(query, "Frontend");
          assert.equal(context.model, selection.model);
          assert.deepEqual(Object.keys(context).sort(), ["model", "signal"]);
          return {
            queries: ["UI engineer", "Web engineer"],
            usage: { inputTokens: 11, outputTokens: 4 },
          };
        },
      },
    ],
  );
  const result = await engine.search(
    { query: "Frontend", filters: { remote: true, locations: ["London"] } },
    {
      providers: ["a", "b"],
      llm: selection,
      policy: { requestBudget: 6, providerBudgets: { b: 3 } },
    },
  );
  assert.equal(calls, 1);
  assert.deepEqual(
    dispatched.a.map(([q, c]) => [q, c]),
    ["Frontend", "UI engineer", "Web engineer"].flatMap((q) => [
      [q, null],
      [q, "next"],
    ]),
  );
  assert.deepEqual(dispatched.b, dispatched.a.slice(0, 3));
  assert.ok(dispatched.a.every(([, , f]) => f.remote === true && !f.locations));
  assert.deepEqual(
    result.metadata.providers.map((p) => p.stopReason),
    ["exhausted", "budget"],
  );
  assert.equal(result.metadata.usage.requests, 9);
  assert.equal(result.metadata.usage.modelInvocations, 1);
  assert.equal(result.metadata.usage.inputTokens, 11);
  assert.equal(result.metadata.usage.outputTokens, 4);
  assert.equal(result.metadata.expansion.status, "expanded");
  assert.equal(result.metadata.expansion.additionalQueries, 2);
});
test("normalized duplicate queries do not spend provider budget", async () => {
  const seen = [];
  const engine = setup(
    {
      a: (q) => {
        seen.push(q.text);
        return page();
      },
    },
    undefined,
    [
      {
        id: "fixture",
        async expand() {
          return { queries: [" UI   Engineer ", "ui engineer"] };
        },
      },
    ],
  );
  const result = await engine.search(
    { query: "ui engineer" },
    { providers: ["a"], llm: selection },
  );
  assert.deepEqual(seen, ["ui engineer"]);
  assert.equal(result.metadata.expansion.status, "unchanged");
});
for (const [label, expand, code] of [
  [
    "malformed",
    async () => ({ queries: ["ok", 42], usage: { inputTokens: 3 } }),
    "invalid-response",
  ],
  [
    "oversized",
    async () => ({ queries: ["one", "two", "three"] }),
    "invalid-response",
  ],
  [
    "exception",
    async () => {
      throw Error("sensitive model diagnostic");
    },
    "unavailable",
  ],
]) {
  test(
    label + " model output falls back once with sanitized diagnostics",
    async () => {
      const seen = [];
      const engine = setup(
        {
          a: (q) => {
            seen.push(q.text);
            return page();
          },
        },
        undefined,
        [{ id: "fixture", expand }],
      );
      const result = await engine.search(
        { query: "Original" },
        { providers: ["a"], llm: selection },
      );
      assert.deepEqual(seen, ["Original"]);
      assert.equal(result.metadata.expansion.status, "fallback");
      assert.equal(result.metadata.usage.modelInvocations, 1);
      assert.equal(
        result.metadata.usage.inputTokens,
        label === "malformed" ? 3 : null,
      );
      assert.equal(result.errors[0].code, code);
      assert.equal(result.errors[0].stage, "query-expansion");
      assert.ok(!JSON.stringify(result).includes("sensitive model diagnostic"));
    },
  );
}
test("a stalled model leaves time for the baseline search and late output is ignored", async () => {
  const clock = manualClock(),
    late = deferred();
  let signal;
  const seen = [];
  const engine = setup(
    {
      a: (q) => {
        seen.push(q.text);
        return page();
      },
    },
    clock,
    [
      {
        id: "fixture",
        expand: (_, ctx) => {
          signal = ctx.signal;
          return late.promise;
        },
      },
    ],
  );
  const pending = engine.search(
    { query: "Original" },
    { providers: ["a"], llm: selection, policy: { deadlineMs: 100 } },
  );
  await clock.advance(49);
  assert.equal(signal.aborted, false);
  await clock.advance(1);
  const result = await pending;
  assert.equal(signal.aborted, true);
  late.resolve({ queries: ["too late"] });
  await tick();
  assert.deepEqual(seen, ["Original"]);
  assert.equal(result.errors[0].code, "timeout");
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.metadata.usage.modelInvocations, 1);
});
test("caller cancellation stops expansion and suppresses provider dispatch", async () => {
  const controller = new AbortController();
  let providerCalls = 0;
  const engine = setup(
    {
      a: () => {
        providerCalls++;
        return page();
      },
    },
    undefined,
    [{ id: "fixture", expand: () => new Promise(() => {}) }],
  );
  const options = {
    providers: ["a"],
    signal: controller.signal,
    llm: selection,
  };
  const pending = engine.search({ query: "x" }, options);
  await tick();
  controller.abort("sensitive cancellation");
  const result = await pending;
  assert.equal(result.errors[0].code, "cancelled");
  assert.equal(result.metadata.usage.modelInvocations, 1);
  const preAborted = await engine.search({ query: "x" }, options);
  assert.equal(preAborted.metadata.usage.modelInvocations, 0);
  assert.equal(providerCalls, 0);
});

test("a retry of the original query consumes the expansion budget", async () => {
  const clock = manualClock(),
    seen = [];
  const engine = setup(
    {
      a: (q) => {
        seen.push(q.text);
        return seen.length === 1
          ? page([], null, [{ code: "unavailable", retryable: true }])
          : page();
      },
    },
    clock,
    [
      {
        id: "fixture",
        async expand() {
          return { queries: ["variant"] };
        },
      },
    ],
  );
  const pending = engine.search(
    { query: "original" },
    {
      providers: ["a"],
      llm: selection,
      policy: { requestBudget: 2, retries: 1 },
    },
  );
  await clock.advance(100);
  const result = await pending;
  assert.deepEqual(seen, ["original", "original"]);
  assert.equal(result.metadata.providers[0].stopReason, "budget");
  assert.equal(result.metadata.usage.retries, 1);
  assert.equal(result.metadata.usage.modelInvocations, 1);
});

test("unknownPolicy distinguishes confirmed matches from uncertain candidates and never confuses remote with worldwide or APAC with Mainland China", async () => {
  const confirmedWorldwide = job("a", "1", {
    remoteEligible: true,
    geoRestrictions: ["Worldwide"],
    visaSponsorship: true,
  });
  const apacOnly = job("a", "2", {
    remoteEligible: true,
    geoRestrictions: ["APAC"],
    visaSponsorship: null,
  });
  const remoteUnknownGeo = job("a", "3", {
    remoteEligible: true,
    geoRestrictions: null,
    visaSponsorship: null,
  });
  const usOnly = job("a", "4", {
    remoteEligible: true,
    geoRestrictions: ["US"],
    visaSponsorship: false,
  });
  const inferredRemote = job("a", "5", {
    remoteEligible: true,
    geoRestrictions: ["CN"],
    visaSponsorship: true,
    fieldStates: { geoRestrictions: "inferred", remoteEligible: "inferred" },
  });
  const engine = setup({
    a: () =>
      page([
        confirmedWorldwide,
        apacOnly,
        remoteUnknownGeo,
        usOnly,
        inferredRemote,
      ]),
  });
  const strict = await run(
    engine,
    ["a"],
    {},
    { remote: true, geoRestrictions: ["CN"], unknownPolicy: "strict" },
  );
  // APAC does NOT match CN; unknown geo fails strict; US-only fails; worldwide & inferred CN pass.
  assert.deepEqual(
    strict.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
      o.uncertainFields ?? [],
    ]),
    [
      ["1", "confirmed", []],
      ["5", "uncertain", ["remote", "geoRestrictions"]],
    ],
  );
  const inclusive = await run(
    engine,
    ["a"],
    {},
    {
      remote: true,
      geoRestrictions: ["CN"],
      visaSponsorship: true,
      unknownPolicy: "include",
    },
  );
  // Confirmed worldwide ranks before uncertain candidates; explicit contradicting US-only & APAC are excluded.
  assert.deepEqual(
    inclusive.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
      o.uncertainFields ?? [],
    ]),
    [
      ["1", "confirmed", []],
      ["3", "uncertain", ["visaSponsorship", "geoRestrictions"]],
      ["5", "uncertain", ["remote", "geoRestrictions"]],
    ],
  );
});

test("cross-provider ATS canonicalization merges equivalent Greenhouse/Lever/Ashby URLs while keeping distinct requisitions separate", async () => {
  const gh1 = job("a", "gh-a", {
    title: "Frontend Engineer",
    locations: ["London, UK"],
    sources: [
      {
        provider: "a",
        postingId: "gh-a",
        url: "https://boards.greenhouse.io/acme/jobs/42?utm_source=feed",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const gh2 = job("b", "gh-b", {
    title: "Frontend Engineer",
    locations: ["London"],
    sources: [
      {
        provider: "b",
        postingId: "gh-b",
        url: "https://job-boards.greenhouse.io/acme/jobs/42/?gh_src=abc",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const lever1 = job("a", "lv-a", {
    title: "Staff Engineer",
    sources: [
      {
        provider: "a",
        postingId: "lv-a",
        url: "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const lever2 = job("b", "lv-b", {
    title: "Staff Engineer",
    applicationUrl:
      "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc/apply?lever-origin=applied",
    sources: [
      {
        provider: "b",
        postingId: "lv-b",
        url: "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc/apply",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  // Separate requisition with identical title and company but distinct URL must NOT merge.
  const distinctReq = job("b", "lv-other", {
    title: "Staff Engineer",
    sources: [
      {
        provider: "b",
        postingId: "lv-other",
        url: "https://jobs.lever.co/acme/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const engine = setup({
    a: () => page([gh1, lever1]),
    b: () => page([gh2, lever2, distinctReq]),
  });
  const result = await run(engine, ["a", "b"]);
  assert.equal(result.metadata.counts.unique, 3);
  const ghMerged = result.opportunities.find(
    (o) => o.job.title === "Frontend Engineer",
  );
  assert.equal(ghMerged.job.sources.length, 2);
  assert.equal(ghMerged.job.fieldStates.locations, "conflicting");
  const leverMerged = result.opportunities.find(
    (o) => o.job.sources.length === 2 && o.job.title === "Staff Engineer",
  );
  assert.ok(leverMerged);
});

test("configurable ranking weights prioritize weighted criteria deterministically", async () => {
  const time = manualClock();
  const strongSkills = job("a", "1", {
    title: "Frontend Engineer",
    requiredSkills: ["TypeScript", "React"],
    publishedAt: "2026-05-05T00:00:00Z",
    applicationUrl: "https://acme.org/jobs/1",
  });
  const veryRecent = job("a", "2", {
    title: "Backend Developer",
    requiredSkills: [],
    publishedAt: "2026-06-02T00:00:00Z",
    applicationUrl: null,
  });
  const engine = setup({ a: () => page([veryRecent, strongSkills]) }, time);
  const skillsFirst = await run(
    engine,
    ["a"],
    {},
    {},
    {
      skills: ["TypeScript", "React"],
      preferRecent: true,
      preferQueryRelevance: true,
      preferEvidenceQuality: true,
      preferSourceReliability: true,
      weights: { skills: 5, recency: 1 },
    },
  );
  assert.equal(skillsFirst.opportunities[0].job.sources[0].postingId, "1");
  assert.equal(skillsFirst.opportunities[0].contributions[0].weight, 5);
  const recencyFirst = await run(
    engine,
    ["a"],
    {},
    {},
    {
      skills: ["TypeScript", "React"],
      preferRecent: true,
      weights: { skills: 1, recency: 10 },
    },
  );
  assert.equal(recencyFirst.opportunities[0].job.sources[0].postingId, "2");
});

test("totalRequestBudget caps dispatches across all providers and timeout after dispatch counts request with unknown cost", async () => {
  const time = manualClock();
  let callsA = 0,
    callsB = 0;
  const engine = setup(
    {
      a: () => {
        callsA++;
        return {
          ...page([job("a", String(callsA))], "p" + callsA),
          usage: { ...usage, reportedCost: { amount: 0, currency: "USD" } },
        };
      },
      b: () => {
        callsB++;
        return new Promise(() => {});
      },
    },
    time,
  );
  const pending = run(engine, ["a", "b"], {
    totalRequestBudget: 2,
    requestBudget: 5,
    timeoutMs: 20,
    retries: 0,
  });
  await time.advance(20);
  const result = await pending;
  assert.equal(callsA + callsB, 2);
  assert.equal(result.metadata.usage.requests, 2);
  // Confirmed zero from provider A + unknown cost from timed-out provider B must yield unknown (null) total cost.
  assert.equal(result.metadata.usage.reportedCost, null);
  assert.equal(result.metadata.providers[0].stopReason, "budget");
});

test("retry jitter adds deterministic bounded delay and cancellation wakes queued tasks immediately", async () => {
  const time = { ...manualClock(), random: () => 0.5 };
  let calls = 0;
  const engine = setup(
    {
      a: () =>
        ++calls === 1
          ? page([], null, [
              {
                provider: "a",
                code: "unavailable",
                message: "temp",
                retryable: true,
              },
            ])
          : page([job("a", "1")]),
    },
    time,
  );
  const pending = run(engine, ["a"], { retryJitterRatio: 0.5, retries: 1 });
  // Base 100ms + 50% * 0.5 = 125ms
  await time.advance(124);
  assert.equal(calls, 1);
  await time.advance(1);
  const outcome = await pending;
  assert.equal(outcome.metadata.status, "complete");
  assert.equal(calls, 2);

  // Queued cancellation test
  const gate = deferred();
  const controller = new AbortController();
  let startedB = false;
  const engine2 = setup({
    a: () => gate.promise,
    b: () => {
      startedB = true;
      return page();
    },
  });
  const queued = engine2.search(
    { query: "x" },
    {
      providers: ["a", "b"],
      policy: { concurrency: 1 },
      signal: controller.signal,
    },
  );
  await tick();
  controller.abort();
  const cancelled = await queued;
  assert.equal(startedB, false);
  assert.equal(cancelled.metadata.providers[1].stopReason, "cancelled");
});
