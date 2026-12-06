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
      mode: "replace",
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
  // Confirmed worldwide ranks first; explicit contradicting US-only is excluded;
  // APAC is uncertain regional eligibility for CN (excluded under strict, retained as uncertain under include).
  assert.deepEqual(
    inclusive.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
      o.uncertainFields ?? [],
    ]),
    [
      ["1", "confirmed", []],
      ["2", "uncertain", ["visaSponsorship", "geoRestrictions"]],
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
  // "London" and "London, UK" reconcile cleanly to the more specific canonical location.
  assert.deepEqual(ghMerged.job.locations, ["London, UK"]);
  assert.equal(ghMerged.job.fieldStates.locations, "confirmed");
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

test("unified 6-state filter evaluation enforces strict, confirmed-only, and include policies consistently", async () => {
  const confirmedMatch = job("a", "confirmed-match", {
    remoteEligible: true,
    fieldStates: { remoteEligible: "confirmed" },
  });
  const confirmedMismatch = job("a", "confirmed-mismatch", {
    remoteEligible: false,
    fieldStates: { remoteEligible: "confirmed" },
  });
  const inferredMatch = job("a", "inferred-match", {
    remoteEligible: true,
    fieldStates: { remoteEligible: "inferred" },
  });
  const inferredMismatch = job("a", "inferred-mismatch", {
    remoteEligible: false,
    fieldStates: { remoteEligible: "inferred" },
  });
  const unknownRemote = job("a", "unknown", {
    remoteEligible: null,
  });
  const conflictingRemote = job("a", "conflicting", {
    remoteEligible: null,
    fieldStates: { remoteEligible: "conflicting" },
  });
  const explicitUnknownWithValue = job("a", "explicit-unknown", {
    remoteEligible: true,
    fieldStates: { remoteEligible: "unknown" },
  });

  const engine = setup({
    a: () =>
      page([
        confirmedMatch,
        confirmedMismatch,
        inferredMatch,
        inferredMismatch,
        unknownRemote,
        conflictingRemote,
        explicitUnknownWithValue,
      ]),
  });

  const strict = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "strict" },
  );
  assert.deepEqual(
    strict.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
    ]),
    [
      ["confirmed-match", "confirmed"],
      ["inferred-match", "uncertain"],
    ],
  );

  const confirmedOnly = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "confirmed-only" },
  );
  assert.deepEqual(
    confirmedOnly.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
    ]),
    [["confirmed-match", "confirmed"]],
  );

  const inclusive = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "include" },
  );
  const inclusiveIds = inclusive.opportunities
    .map((o) => o.job.sources[0].postingId)
    .sort();
  assert.deepEqual(inclusiveIds, [
    "confirmed-match",
    "conflicting",
    "explicit-unknown",
    "inferred-match",
    "inferred-mismatch",
    "unknown",
  ]);
  // Confirmed mismatch must still be excluded even under include.
  assert.ok(!inclusiveIds.includes("confirmed-mismatch"));
  // Explicit unknown value must never be reported as confirmed.
  const explicitEntry = inclusive.opportunities.find(
    (o) => o.job.sources[0].postingId === "explicit-unknown",
  );
  assert.equal(explicitEntry.matchStatus, "uncertain");
  assert.deepEqual(explicitEntry.uncertainFields, ["remote"]);
});

test("filter pushdown withholds upstream filters under unknownPolicy=include so uncertain candidates survive", async () => {
  const seenFilters = [];
  const engine = setup({
    a: (q) => {
      seenFilters.push(q.filters);
      const rows = [
        job("a", "known-remote", { remoteEligible: true }),
        job("a", "unknown-remote", { remoteEligible: null }),
      ];
      // Simulate upstream API dropping unknown-remote when remote=true is pushed down.
      return page(
        q.filters.remote === true
          ? rows.filter((r) => r.remoteEligible === true)
          : rows,
      );
    },
  });

  const inclusive = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "include" },
  );
  assert.deepEqual(seenFilters[0], {});
  assert.equal(inclusive.opportunities.length, 2);
  assert.equal(
    inclusive.opportunities.find(
      (o) => o.job.sources[0].postingId === "unknown-remote",
    ).matchStatus,
    "uncertain",
  );

  const strict = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "strict" },
  );
  assert.deepEqual(seenFilters[1], { remote: true });
  assert.equal(strict.opportunities.length, 1);
});

test("default ranking produces explainable non-zero relevance ordering and stays numerically stable for extreme weights", async () => {
  const time = manualClock();
  const exactTitle = job("a", "exact", {
    title: "Frontend Engineer",
    excerpt: "TypeScript and React UI architecture",
    publishedAt: "2026-06-01T00:00:00Z",
    applicationUrl: "https://acme.org/jobs/exact",
  });
  const weakMatch = job("a", "weak", {
    title: "Platform Operations Specialist",
    excerpt: "General infrastructure support",
    publishedAt: "2026-05-05T00:00:00Z",
    applicationUrl: null,
  });
  const undatedExact = job("a", "undated", {
    title: "Frontend Engineer",
    excerpt: "TypeScript and React UI architecture",
    publishedAt: null,
    applicationUrl: "https://acme.org/jobs/undated",
  });
  const engine = setup(
    { a: () => page([weakMatch, undatedExact, exactTitle]) },
    time,
  );
  const res = await engine.search(
    { query: "Frontend Engineer" },
    { providers: ["a"] },
  );
  assert.equal(res.opportunities[0].job.sources[0].postingId, "exact");
  assert.equal(res.opportunities[1].job.sources[0].postingId, "undated");
  assert.equal(res.opportunities[2].job.sources[0].postingId, "weak");
  assert.ok(res.opportunities[0].score > res.opportunities[1].score);
  assert.ok(res.opportunities[1].score > res.opportunities[2].score);
  assert.ok(res.opportunities[2].score > 0);
  assert.ok(
    res.opportunities[0].contributions.some(
      (c) => c.criterion === "queryRelevance",
    ),
  );
  // Missing publishedAt gets a neutral score (0.5), not 0.
  assert.equal(
    res.opportunities[1].contributions.find((c) => c.criterion === "recency")
      .score,
    0.5,
  );

  // Large bounded weights must stay numerically stable without Infinity/NaN.
  const extreme = await engine.search(
    {
      query: "Frontend Engineer",
      preferences: {
        preferQueryRelevance: true,
        preferEvidenceQuality: true,
        weights: { queryRelevance: 1_000_000, evidenceQuality: 1_000_000 },
      },
    },
    { providers: ["a"] },
  );
  for (const entry of extreme.opportunities) {
    assert.ok(Number.isFinite(entry.score));
    assert.ok(entry.score >= 0 && entry.score <= 1);
  }
});

test("candidate retrieval limits decouple maxResults from providerPageSize, cap memory, and preserve multi-provider fairness", async () => {
  const seenLimits = [];
  const makePaginated = (id, count) => (_, ctx) => {
    seenLimits.push([id, ctx.limit]);
    const start = ctx.cursor === null ? 0 : Number(ctx.cursor);
    const batch = [];
    for (let i = start; i < Math.min(count, start + ctx.limit); i++) {
      batch.push(job(id, `${id}-${i}`, { title: `Frontend Engineer ${i}` }));
    }
    const next =
      start + batch.length < count ? String(start + batch.length) : null;
    return page(batch, next);
  };

  // Requesting 5 final results should NOT restrict provider page size to 5.
  const engine1 = setup({ a: makePaginated("a", 30) });
  const r1 = await run(engine1, ["a"], { maxResults: 5, requestBudget: 2 });
  assert.equal(seenLimits[0][1], 25);
  assert.equal(r1.opportunities.length, 5);
  assert.equal(r1.metadata.counts.valid, 30);

  // maxCandidates caps in-memory accumulation and shares fairly across providers.
  const engine2 = setup({
    a: makePaginated("a", 50),
    b: makePaginated("b", 50),
  });
  const r2 = await run(engine2, ["a", "b"], {
    maxResults: 5,
    maxCandidates: 10,
    providerPageSize: 4,
    requestBudget: 5,
  });
  assert.equal(r2.metadata.counts.valid, 10);
  assert.equal(r2.opportunities.length, 5);
  // Each provider gets fair share (5 of 10) and stops cleanly with candidate-limit.
  assert.deepEqual(
    r2.metadata.providers.map((p) => [p.provider, p.valid, p.stopReason]),
    [
      ["a", 5, "candidate-limit"],
      ["b", 5, "candidate-limit"],
    ],
  );
});

test("field-specific merging unions skills, prefers richer excerpts, orders updatedAt chronologically, reconciles precision, and preserves confirmed-vs-inferred conflicts", async () => {
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/777";
  const a = job("a", "a-1", {
    title: "Staff Engineer",
    company: "Acme, Inc.",
    excerpt: "Short snippet",
    requiredSkills: ["TypeScript"],
    locations: ["London"],
    updatedAt: "2026-05-01T10:00:00Z",
    publishedAt: "2026-04-28T00:00:00Z",
    remoteEligible: true,
    salary: { min: 150000, max: null, currency: "USD", period: "year" },
    fieldStates: {
      company: "confirmed",
      requiredSkills: "confirmed",
      locations: "confirmed",
      updatedAt: "confirmed",
      publishedAt: "confirmed",
      remoteEligible: "confirmed",
      salary: "confirmed",
    },
    sources: [
      {
        provider: "a",
        postingId: "a-1",
        url: sharedUrl,
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [
          { field: "publishedAt", excerpt: "2026-04-28", status: "confirmed" },
        ],
      },
    ],
  });
  const b = job("b", "b-1", {
    title: "Staff Engineer",
    company: "Acme",
    excerpt:
      "Detailed staff engineering role leading distributed TypeScript and Rust systems across Europe.",
    requiredSkills: ["typescript", "Rust", "React"],
    locations: ["London, UK"],
    updatedAt: "2026-05-05T15:30:00Z",
    publishedAt: "2026-04-28T14:20:00Z",
    remoteEligible: false,
    salary: { min: 150000, max: 190000, currency: "USD", period: "year" },
    fieldStates: {
      company: "confirmed",
      requiredSkills: "inferred",
      locations: "confirmed",
      updatedAt: "confirmed",
      publishedAt: "confirmed",
      remoteEligible: "inferred",
      salary: "confirmed",
    },
    sources: [
      {
        provider: "b",
        postingId: "b-1",
        url: "https://job-boards.greenhouse.io/acme/jobs/777?gh_src=feed",
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [],
      },
    ],
  });

  const engine = setup({ a: () => page([a]), b: () => page([b]) });
  const res = await run(engine, ["b", "a"]);
  assert.equal(res.metadata.counts.unique, 1);
  const merged = res.opportunities[0].job;
  assert.deepEqual(merged.requiredSkills, ["TypeScript", "Rust", "React"]);
  assert.match(merged.excerpt, /distributed TypeScript and Rust/);
  assert.equal(merged.updatedAt, "2026-05-05T15:30:00Z");
  assert.equal(merged.fieldStates.updatedAt, "confirmed");
  assert.equal(merged.publishedAt, "2026-04-28T14:20:00Z");
  assert.equal(merged.fieldStates.publishedAt, "confirmed");
  assert.deepEqual(merged.locations, ["London, UK"]);
  assert.equal(merged.fieldStates.locations, "confirmed");
  assert.deepEqual(merged.salary, {
    min: 150000,
    max: 190000,
    currency: "USD",
    period: "year",
  });
  // Confirmed true vs inferred false retains confirmed value, downgrades state to inferred,
  // and preserves contradictory evidence.
  assert.equal(merged.remoteEligible, true);
  assert.equal(merged.fieldStates.remoteEligible, "inferred");
  assert.ok(
    merged.sources.some((s) =>
      s.evidence.some(
        (e) => e.field === "remoteEligible" && e.status === "conflicting",
      ),
    ),
  );

  // Genuine confirmed location conflict (London vs Berlin on same postingId) marks conflicting.
  const c1 = job("a", "same-id", { locations: ["London"] });
  const c2 = job("a", "same-id", { locations: ["Berlin"] });
  const conflictRes = await run(setup({ a: () => page([c1, c2]) }), ["a"]);
  assert.equal(conflictRes.opportunities[0].job.locations, null);
  assert.equal(
    conflictRes.opportunities[0].job.fieldStates.locations,
    "conflicting",
  );
});

test("temporal interval filtering handles 24h/48h boundaries, date-only overlap, relative dates, timezone offsets, and never substitutes updatedAt", async () => {
  // Reference time: 2026-06-02T12:00:00Z
  const time = {
    ...manualClock(),
    now: () => Date.parse("2026-06-02T12:00:00Z"),
  };
  const exactWithin24h = job("a", "exact-tz", {
    // 2026-06-01T14:00:00-04:00 === 2026-06-01T18:00:00Z (18h ago)
    publishedAt: "2026-06-01T14:00:00-04:00",
  });
  const dateOnlyBoundary48h = job("a", "date-only-overlap", {
    // Date-only 2026-05-31 covers [2026-05-31T00:00:00Z .. 2026-05-31T23:59:59.999Z],
    // which overlaps 48h cutoff (2026-05-31T12:00:00Z) without proving inclusion!
    publishedAt: "2026-05-31T00:00:00Z",
    publishedWindow: {
      precision: "date-only",
      earliest: "2026-05-31T00:00:00Z",
      latest: "2026-05-31T23:59:59.999Z",
      originalText: "2026-05-31",
    },
  });
  const relativeWithin24h = job("a", "relative-14h", {
    publishedAt: null,
    sources: [
      {
        provider: "a",
        postingId: "relative-14h",
        url: "https://example.org/jobs/relative-14h",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [
          {
            field: "relative_posted_at",
            excerpt: "14 hours ago",
            status: "inferred",
          },
        ],
      },
    ],
  });
  const updatedOnlyNoPublished = job("a", "updated-only", {
    publishedAt: null,
    updatedAt: "2026-06-02T11:00:00Z",
  });
  const conflictingPublished = job("a", "conflicting-date", {
    publishedAt: null,
    fieldStates: { publishedAt: "conflicting" },
  });

  const engine = setup(
    {
      a: () =>
        page([
          exactWithin24h,
          dateOnlyBoundary48h,
          relativeWithin24h,
          updatedOnlyNoPublished,
          conflictingPublished,
        ]),
    },
    time,
  );

  // Strict --since 48h (publishedFrom = 2026-05-31T12:00:00Z):
  // exact-tz (confirmed) and relative-14h (inferred-match) pass;
  // date-only-overlap (boundary uncertain), updated-only (unknown), conflicting-date fail.
  const strict48h = await run(
    engine,
    ["a"],
    {},
    { publishedFrom: "2026-05-31T12:00:00Z", unknownPolicy: "strict" },
  );
  assert.deepEqual(
    strict48h.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
    ]),
    [
      ["exact-tz", "confirmed"],
      ["relative-14h", "uncertain"],
    ],
  );

  // Confirmed-only --since 48h accepts ONLY exact-tz!
  const confirmed48h = await run(
    engine,
    ["a"],
    {},
    { publishedFrom: "2026-05-31T12:00:00Z", unknownPolicy: "confirmed-only" },
  );
  assert.deepEqual(
    confirmed48h.opportunities.map((o) => o.job.sources[0].postingId),
    ["exact-tz"],
  );

  // Include --since 48h retains date-only-overlap, updated-only, and conflicting-date as uncertain!
  const inclusive48h = await run(
    engine,
    ["a"],
    {},
    { publishedFrom: "2026-05-31T12:00:00Z", unknownPolicy: "include" },
  );
  assert.equal(inclusive48h.opportunities.length, 5);
  const overlapEntry = inclusive48h.opportunities.find(
    (o) => o.job.sources[0].postingId === "date-only-overlap",
  );
  assert.equal(overlapEntry.matchStatus, "uncertain");
  assert.deepEqual(overlapEntry.uncertainFields, ["publishedAt"]);
});

test("keyword filtering uses technical boundaries and internal searchable content without false positives", async () => {
  const { attachSearchableContent } = await import("@workspace/core");
  const realGo = job("a", "go-role", {
    title: "Backend Engineer",
    excerpt: "Short summary only.",
    requiredSkills: null,
  });
  attachSearchableContent(
    realGo,
    "Short summary only. " + "x ".repeat(1200) + "Core stack: Golang and C++.",
  );
  const falseGo = job("a", "google-role", {
    title: "Google Cloud Operations",
    excerpt: "Going forward we use JavaScript and CSS.",
    requiredSkills: null,
  });

  const engine = setup({ a: () => page([realGo, falseGo]) });
  const res = await run(
    engine,
    ["a"],
    {},
    { includeKeywords: ["Go", "C++"], excludeKeywords: ["Java"] },
  );
  assert.deepEqual(
    res.opportunities.map((o) => o.job.sources[0].postingId),
    ["go-role"],
  );
  // Raw internal searchable text must never leak into serialized JSON output.
  assert.ok(!JSON.stringify(res).includes("Core stack: Golang"));
});

test("execution status distinguishes skipped providers, missing credentials (unauthorized), and complete zero-match searches", async () => {
  const engine = setup({
    a: () => page([job("a", "1")]),
    b: () => page([job("b", "2")]),
    c: () =>
      page([], null, [
        {
          provider: "c",
          code: "unauthorized",
          message: "missing key",
          retryable: false,
        },
      ]),
  });

  // With totalRequestBudget=1 and concurrency=1, provider b is skipped before execution (attempts=0 -> status="skipped").
  const budgetSkipped = await run(engine, ["a", "b"], {
    concurrency: 1,
    totalRequestBudget: 1,
  });
  assert.equal(budgetSkipped.metadata.status, "partial");
  assert.equal(budgetSkipped.metadata.providers[0].status, "complete");
  assert.equal(budgetSkipped.metadata.providers[1].status, "skipped");
  assert.equal(budgetSkipped.metadata.providers[1].attempts, 0);
  assert.equal(budgetSkipped.metadata.providers[1].stopReason, "budget");

  // Missing credentials report stopReason="unauthorized".
  const unauth = await run(engine, ["c"]);
  assert.equal(unauth.metadata.status, "failed");
  assert.equal(unauth.metadata.providers[0].stopReason, "unauthorized");

  // Complete search with zero matching opportunities returns status="complete".
  const zeroMatch = await run(
    engine,
    ["a"],
    {},
    { includeKeywords: ["NonExistentKeywordXYZ"] },
  );
  assert.equal(zeroMatch.metadata.status, "complete");
  assert.equal(zeroMatch.opportunities.length, 0);
});

test("structured geographic eligibility merging preserves exclusions deterministically regardless of order", async () => {
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/8801";
  const withoutExclusion = job("a", "geo-a", {
    title: "Remote Engineer",
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: [],
      originalWording: ["Worldwide"],
    },
    sources: [
      {
        provider: "a",
        postingId: "geo-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const withCnExclusion = job("b", "geo-b", {
    title: "Remote Engineer",
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except China"],
    },
    sources: [
      {
        provider: "b",
        postingId: "geo-b",
        url: "https://job-boards.greenhouse.io/acme/jobs/8801",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });

  // Order 1: a then b
  const engineAB = setup({
    a: () => page([withoutExclusion]),
    b: () => page([withCnExclusion]),
  });
  // Order 2: b then a (swap provider IDs so record sort order reverses)
  const engineBA = setup({
    a: () =>
      page([
        {
          ...withCnExclusion,
          sources: [{ ...withCnExclusion.sources[0], provider: "a" }],
        },
      ]),
    b: () =>
      page([
        {
          ...withoutExclusion,
          sources: [{ ...withoutExclusion.sources[0], provider: "b" }],
        },
      ]),
  });

  const mergedAB = await run(engineAB, ["a", "b"]);
  const mergedBA = await run(engineBA, ["a", "b"]);
  assert.equal(mergedAB.opportunities.length, 1);
  assert.deepEqual(
    mergedAB.opportunities[0].job.geoEligibility.excludedCountries,
    ["CN"],
  );
  assert.deepEqual(
    mergedBA.opportunities[0].job.geoEligibility.excludedCountries,
    ["CN"],
  );
  assert.equal(
    mergedAB.opportunities[0].job.fieldStates.geoRestrictions,
    "confirmed",
  );
  assert.match(mergedAB.opportunities[0].job.geoRestrictions.join(" "), /CN/);

  // Mainland China MUST NOT be classified as eligible!
  const cnStrict = await run(
    engineAB,
    ["a", "b"],
    {},
    { geoRestrictions: ["CN"], unknownPolicy: "strict" },
  );
  assert.equal(cnStrict.opportunities.length, 0);
  // Germany remains eligible.
  const deStrict = await run(
    engineAB,
    ["a", "b"],
    {},
    { geoRestrictions: ["DE"], unknownPolicy: "strict" },
  );
  assert.equal(deStrict.opportunities.length, 1);
  assert.equal(deStrict.opportunities[0].matchStatus, "confirmed");
});

test("geographic merging distinguishes missing exclusions from confirmed-no-exclusions, never promotes inferred exclusions, and preserves conflicts", async () => {
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/8802";

  // 1. Confirmed Worldwide (unspecified exclusions) + Inferred Worldwide (except CN):
  //    Must preserve CN exclusion AND NOT promote inferred exclusion to confirmed!
  const confirmedWw = job("a", "ci-a", {
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: [],
      originalWording: ["Worldwide"],
    },
    fieldStates: { geoRestrictions: "confirmed" },
    sources: [
      {
        provider: "a",
        postingId: "ci-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const inferredExcl = job("b", "ci-b", {
    geoRestrictions: ["Worldwide (except CN)"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except Mainland China"],
    },
    fieldStates: { geoRestrictions: "inferred" },
    sources: [
      {
        provider: "b",
        postingId: "ci-b",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const eng1 = setup({
    a: () => page([confirmedWw]),
    b: () => page([inferredExcl]),
  });
  const res1 = await run(eng1, ["a", "b"]);
  assert.deepEqual(res1.opportunities[0].job.geoEligibility.excludedCountries, [
    "CN",
  ]);
  assert.equal(
    res1.opportunities[0].job.fieldStates.geoRestrictions,
    "inferred",
  );
  assert.equal(
    (
      await run(
        eng1,
        ["a", "b"],
        {},
        { geoRestrictions: ["CN"], unknownPolicy: "strict" },
      )
    ).opportunities.length,
    0,
  );
  const cnInclude = await run(
    eng1,
    ["a", "b"],
    {},
    { geoRestrictions: ["CN"], unknownPolicy: "include" },
  );
  assert.equal(cnInclude.opportunities.length, 1);
  assert.equal(cnInclude.opportunities[0].matchStatus, "uncertain");

  // 2. Explicitly confirmed absence of exclusions vs explicit exclusion -> conflicting!
  const confirmedNoExcl = job("a", "ne-a", {
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: [],
      exclusionsConfirmed: true,
      originalWording: ["Worldwide with no country exclusions"],
    },
    fieldStates: { geoRestrictions: "confirmed" },
    sources: [
      {
        provider: "a",
        postingId: "ne-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const eng2 = setup({
    a: () => page([confirmedNoExcl]),
    b: () =>
      page([
        {
          ...inferredExcl,
          fieldStates: { geoRestrictions: "confirmed" },
        },
      ]),
  });
  const res2 = await run(eng2, ["a", "b"]);
  assert.equal(res2.opportunities[0].job.geoRestrictions, null);
  assert.equal(res2.opportunities[0].job.geoEligibility, undefined);
  assert.equal(
    res2.opportunities[0].job.fieldStates.geoRestrictions,
    "conflicting",
  );

  // 3. Different non-empty exclusions (CN vs RU) must NOT be silently unioned -> conflicting!
  const exclCn = job("a", "ex-a", {
    geoRestrictions: ["Worldwide (except CN)"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except CN"],
    },
    sources: [
      {
        provider: "a",
        postingId: "ex-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const exclRu = job("b", "ex-b", {
    geoRestrictions: ["Worldwide (except RU)"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["RU"],
      originalWording: ["Worldwide except RU"],
    },
    sources: [
      {
        provider: "b",
        postingId: "ex-b",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const eng3 = setup({ a: () => page([exclCn]), b: () => page([exclRu]) });
  const res3 = await run(eng3, ["a", "b"]);
  assert.equal(res3.opportunities[0].job.geoRestrictions, null);
  assert.equal(res3.opportunities[0].job.geoEligibility, undefined);
  assert.equal(
    res3.opportunities[0].job.fieldStates.geoRestrictions,
    "conflicting",
  );

  // 4. Different allowed countries (US vs US+CA) must NOT be unioned -> conflicting!
  const usOnly = job("a", "al-a", {
    geoRestrictions: ["US"],
    sources: [
      {
        provider: "a",
        postingId: "al-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const usCa = job("b", "al-b", {
    geoRestrictions: ["US", "CA"],
    sources: [
      {
        provider: "b",
        postingId: "al-b",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const eng4 = setup({ a: () => page([usOnly]), b: () => page([usCa]) });
  const res4 = await run(eng4, ["a", "b"]);
  assert.equal(res4.opportunities[0].job.geoRestrictions, null);
  assert.equal(
    res4.opportunities[0].job.fieldStates.geoRestrictions,
    "conflicting",
  );
});

test("geographic merging handles country aliases, structured-only, legacy-only, mixed observations, unknown regional eligibility, and same-source duplicates", async () => {
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/8803";

  // 1. Equivalent country aliases ("Mainland China" + "中国大陆") reconcile cleanly to CN.
  const aliasA = job("a", "al-1", {
    geoRestrictions: ["Mainland China"],
    sources: [
      {
        provider: "a",
        postingId: "al-1",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const aliasB = job("b", "al-2", {
    geoRestrictions: ["中国大陆"],
    sources: [
      {
        provider: "b",
        postingId: "al-2",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const aliasRes = await run(
    setup({ a: () => page([aliasA]), b: () => page([aliasB]) }),
    ["a", "b"],
  );
  assert.deepEqual(aliasRes.opportunities[0].job.geoRestrictions, ["CN"]);
  assert.equal(
    aliasRes.opportunities[0].job.fieldStates.geoRestrictions,
    "confirmed",
  );

  // 2. Structured-only (geoRestrictions: null) + Legacy-only (geoEligibility: undefined) mixed merge:
  const structuredOnly = job("a", "mx-1", {
    geoRestrictions: null,
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except China"],
    },
    sources: [
      {
        provider: "a",
        postingId: "mx-1",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const legacyOnly = job("b", "mx-2", {
    geoRestrictions: ["Worldwide"],
    sources: [
      {
        provider: "b",
        postingId: "mx-2",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const mixedRes = await run(
    setup({ a: () => page([structuredOnly]), b: () => page([legacyOnly]) }),
    ["a", "b"],
  );
  assert.deepEqual(
    mixedRes.opportunities[0].job.geoEligibility.excludedCountries,
    ["CN"],
  );
  assert.deepEqual(mixedRes.opportunities[0].job.geoRestrictions, [
    "Worldwide (except CN)",
  ]);

  // 3. Structured-only single record stays consistent and filters CN out.
  const structOnlyEng = setup({ a: () => page([structuredOnly]) });
  const structOnlyAll = await run(structOnlyEng, ["a"]);
  assert.deepEqual(structOnlyAll.opportunities[0].job.geoRestrictions, [
    "Worldwide (except CN)",
  ]);
  assert.equal(
    (
      await run(
        structOnlyEng,
        ["a"],
        {},
        { geoRestrictions: ["CN"], unknownPolicy: "strict" },
      )
    ).opportunities.length,
    0,
  );

  // 4. Legacy-only with inline exclusion reconciles with legacy Worldwide.
  const legA = job("a", "lg-1", {
    geoRestrictions: ["Worldwide"],
    sources: [
      {
        provider: "a",
        postingId: "lg-1",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const legB = job("b", "lg-2", {
    geoRestrictions: ["Worldwide (except China)"],
    sources: [
      {
        provider: "b",
        postingId: "lg-2",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const legEng = setup({ a: () => page([legA]), b: () => page([legB]) });
  assert.equal(
    (
      await run(
        legEng,
        ["a", "b"],
        {},
        { geoRestrictions: ["CN"], unknownPolicy: "strict" },
      )
    ).opportunities.length,
    0,
  );

  // 5. Unknown regional eligibility (APAC aliases) stays uncertain for CN, never collapses.
  const apacA = job("a", "ap-1", {
    geoRestrictions: ["Asia-Pacific"],
    sources: [
      {
        provider: "a",
        postingId: "ap-1",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const apacB = job("b", "ap-2", {
    geoRestrictions: ["亚太"],
    sources: [
      {
        provider: "b",
        postingId: "ap-2",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const apacEng = setup({ a: () => page([apacA]), b: () => page([apacB]) });
  const apacStrictCn = await run(
    apacEng,
    ["a", "b"],
    {},
    { geoRestrictions: ["CN"], unknownPolicy: "strict" },
  );
  assert.equal(apacStrictCn.opportunities.length, 0);
  const apacIncCn = await run(
    apacEng,
    ["a", "b"],
    {},
    { geoRestrictions: ["CN"], unknownPolicy: "include" },
  );
  assert.equal(apacIncCn.opportunities.length, 1);
  assert.equal(apacIncCn.opportunities[0].matchStatus, "uncertain");

  // 6. Multiple observations from the same source with same postingId reconcile deterministically.
  const sameSrc1 = job("a", "dup-1", {
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: [],
      originalWording: ["Worldwide"],
    },
  });
  const sameSrc2 = job("a", "dup-1", {
    geoRestrictions: ["Worldwide (except CN)"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except CN"],
    },
  });
  const sameSrcRes = await run(setup({ a: () => page([sameSrc1, sameSrc2]) }), [
    "a",
  ]);
  assert.equal(sameSrcRes.metadata.counts.unique, 1);
  assert.deepEqual(
    sameSrcRes.opportunities[0].job.geoEligibility.excludedCountries,
    ["CN"],
  );
});

test("ranking preferences augment default relevance by default, prevent duplicate criteria, and support replace mode", async () => {
  const time = manualClock();
  const relevantWithSkills = job("a", "rel-skills", {
    title: "Frontend Engineer",
    excerpt: "TypeScript and React UI architecture",
    requiredSkills: ["React", "TypeScript"],
    publishedAt: "2026-06-01T00:00:00Z",
    applicationUrl: "https://acme.org/jobs/rel-skills",
  });
  const relevantNoSkills = job("a", "rel-noskills", {
    title: "Frontend Engineer",
    excerpt: "Web UI engineering role",
    requiredSkills: [],
    publishedAt: "2026-06-01T00:00:00Z",
    applicationUrl: "https://acme.org/jobs/rel-noskills",
  });
  const irrelevantWithSkills = job("a", "irrel-skills", {
    title: "Sales Recruiter",
    excerpt: "Recruiting sales representatives for enterprise accounts",
    requiredSkills: ["React", "TypeScript"],
    publishedAt: "2026-05-05T00:00:00Z",
    applicationUrl: null,
  });

  const engine = setup(
    {
      a: () =>
        page([irrelevantWithSkills, relevantNoSkills, relevantWithSkills]),
    },
    time,
  );

  // 1. Skills-only preferences MUST retain default query/title relevance (augment mode).
  const skillsOnly = await engine.search(
    {
      query: "Frontend Engineer",
      preferences: { skills: ["React", "TypeScript"] },
    },
    { providers: ["a"] },
  );
  assert.deepEqual(
    skillsOnly.opportunities.map((o) => o.job.sources[0].postingId),
    ["rel-skills", "rel-noskills", "irrel-skills"],
  );
  const topCriteria = skillsOnly.opportunities[0].contributions.map(
    (c) => c.criterion,
  );
  assert.ok(topCriteria.includes("skills"));
  assert.ok(topCriteria.includes("queryRelevance"));
  assert.ok(topCriteria.includes("titleRelevance"));
  assert.ok(topCriteria.includes("eligibilityCertainty"));
  assert.equal(new Set(topCriteria).size, topCriteria.length);

  // 2. Recency-only preferences keep default relevance and list recency ONCE.
  const recencyOnly = await engine.search(
    {
      query: "Frontend Engineer",
      preferences: { preferRecent: true },
    },
    { providers: ["a"] },
  );
  const recCriteria = recencyOnly.opportunities[0].contributions.map(
    (c) => c.criterion,
  );
  assert.equal(recCriteria.filter((c) => c === "recency").length, 1);
  assert.ok(recCriteria.includes("queryRelevance"));

  // 3. Multiple preferences + custom weights override defaults without duplicate criteria.
  const multiPrefs = await engine.search(
    {
      query: "Frontend Engineer",
      preferences: {
        skills: ["React", "TypeScript"],
        remote: true,
        locations: ["London"],
        preferRecent: true,
        weights: { skills: 4, queryRelevance: 2, recency: 1.5 },
      },
    },
    { providers: ["a"] },
  );
  const multiContrib = multiPrefs.opportunities[0].contributions;
  const multiNames = multiContrib.map((c) => c.criterion);
  assert.equal(new Set(multiNames).size, multiNames.length);
  assert.equal(multiContrib.find((c) => c.criterion === "skills").weight, 4);
  assert.equal(
    multiContrib.find((c) => c.criterion === "queryRelevance").weight,
    2,
  );
  assert.equal(multiContrib.find((c) => c.criterion === "recency").weight, 1.5);

  // 4. Explicitly disabled default criteria stay disabled even with other preferences or weights.
  const disabledDefaults = await engine.search(
    {
      query: "Frontend Engineer",
      preferences: {
        skills: ["React"],
        preferQueryRelevance: false,
        preferRecent: false,
        preferEvidenceQuality: false,
        preferSourceReliability: false,
        preferEligibilityCertainty: false,
        weights: { recency: 5 },
      },
    },
    { providers: ["a"] },
  );
  assert.deepEqual(
    disabledDefaults.opportunities[0].contributions.map((c) => c.criterion),
    ["skills"],
  );

  // 5. Explicit replace mode uses ONLY caller-configured ranking criteria.
  const replaced = await engine.search(
    {
      query: "Frontend Engineer",
      preferences: {
        mode: "replace",
        skills: ["React", "TypeScript"],
      },
    },
    { providers: ["a"] },
  );
  assert.deepEqual(
    replaced.opportunities[0].contributions.map((c) => c.criterion),
    ["skills"],
  );
  // In replace mode with skills-only, irrelevantWithSkills ties relevantWithSkills at score 1.0.
  assert.equal(replaced.opportunities[0].score, 1);
  assert.equal(replaced.opportunities[1].score, 1);
  assert.equal(replaced.opportunities[2].score, 0);
});

test("ranking handles missing or unknown metadata safely and breaks ties deterministically", async () => {
  const time = manualClock();
  const explicitUnknownRemote = job("a", "unk-remote", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "unknown" },
    publishedAt: null,
  });
  const confirmedRemote = job("a", "conf-remote", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "confirmed" },
    publishedAt: null,
  });
  const engine = setup(
    { a: () => page([explicitUnknownRemote, confirmedRemote]) },
    time,
  );

  // Explicit unknown remoteEligible must NOT receive a remote match score of 1!
  const remotePref = await engine.search(
    {
      query: "Frontend Engineer",
      preferences: { remote: true },
    },
    { providers: ["a"] },
  );
  assert.equal(
    remotePref.opportunities[0].job.sources[0].postingId,
    "conf-remote",
  );
  const unkEntry = remotePref.opportunities.find(
    (o) => o.job.sources[0].postingId === "unk-remote",
  );
  assert.equal(
    unkEntry.contributions.find((c) => c.criterion === "remote").score,
    0,
  );
  // Missing publishedAt gets neutral 0.5 in augment default ranking when preferRecent is unset.
  assert.equal(
    unkEntry.contributions.find((c) => c.criterion === "recency").score,
    0.5,
  );

  // Deterministic tie-breaking: confirmed precedes uncertain, then deterministic identity.
  const tieA = job("a", "tie-a", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "confirmed" },
  });
  const tieB = job("a", "tie-b", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "inferred" },
  });
  const tieC = job("a", "tie-c", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "confirmed" },
  });
  const tieEngine = setup({ a: () => page([tieC, tieB, tieA]) }, time);
  const tied = await tieEngine.search(
    {
      query: "Frontend Engineer",
      filters: { remote: true, unknownPolicy: "strict" },
      preferences: { mode: "replace", skills: ["TypeScript"] },
    },
    { providers: ["a"] },
  );
  assert.deepEqual(
    tied.opportunities.map((o) => [o.job.sources[0].postingId, o.matchStatus]),
    [
      ["tie-a", "confirmed"],
      ["tie-c", "confirmed"],
      ["tie-b", "uncertain"],
    ],
  );
});

test("cross-provider temporal merging detects conflicting publication windows, reconciles date-only with exact timestamps, and preserves explicit unknown state", async () => {
  const time = {
    ...manualClock(),
    now: () => Date.parse("2026-06-02T12:00:00Z"),
  };
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/9901";

  // 1. Disjoint publishedWindow observations (no publishedAt) must become conflicting, NOT silently pick first!
  const winA = job("a", "tw-a", {
    publishedAt: null,
    publishedWindow: {
      precision: "relative",
      earliest: "2026-06-01T00:00:00Z",
      latest: "2026-06-01T12:00:00Z",
      originalText: "yesterday",
    },
    sources: [
      {
        provider: "a",
        postingId: "tw-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [],
      },
    ],
  });
  const winB = job("b", "tw-b", {
    publishedAt: null,
    publishedWindow: {
      precision: "relative",
      earliest: "2026-05-01T00:00:00Z",
      latest: "2026-05-02T00:00:00Z",
      originalText: "30+ days ago",
    },
    sources: [
      {
        provider: "b",
        postingId: "tw-b",
        url: sharedUrl,
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [],
      },
    ],
  });
  const conflictWinRes = await run(
    setup({ a: () => page([winA]), b: () => page([winB]) }, time),
    ["a", "b"],
  );
  assert.equal(conflictWinRes.opportunities[0].job.publishedAt, null);
  assert.equal(conflictWinRes.opportunities[0].job.publishedWindow, undefined);
  assert.equal(
    conflictWinRes.opportunities[0].job.fieldStates?.publishedAt,
    "conflicting",
  );

  // 2. Conflicting relative_posted_at evidence across sources must evaluate as conflicting, NOT pick first!
  const relConflictA = job("a", "rc-a", {
    publishedAt: null,
    sources: [
      {
        provider: "a",
        postingId: "rc-a",
        url: "https://boards.greenhouse.io/acme/jobs/9902",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [
          {
            field: "relative_posted_at",
            excerpt: "14 hours ago",
            status: "inferred",
          },
        ],
      },
    ],
  });
  const relConflictB = job("b", "rc-b", {
    publishedAt: null,
    sources: [
      {
        provider: "b",
        postingId: "rc-b",
        url: "https://boards.greenhouse.io/acme/jobs/9902",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [
          {
            field: "relative_posted_at",
            excerpt: "20 days ago",
            status: "inferred",
          },
        ],
      },
    ],
  });
  const relConflictEng = setup(
    { a: () => page([relConflictA]), b: () => page([relConflictB]) },
    time,
  );
  const relStrict = await run(
    relConflictEng,
    ["a", "b"],
    {},
    { publishedFrom: "2026-06-01T00:00:00Z", unknownPolicy: "strict" },
  );
  assert.equal(relStrict.opportunities.length, 0);
  const relInclude = await run(
    relConflictEng,
    ["a", "b"],
    {},
    { publishedFrom: "2026-06-01T00:00:00Z", unknownPolicy: "include" },
  );
  assert.equal(relInclude.opportunities.length, 1);
  assert.equal(relInclude.opportunities[0].matchStatus, "uncertain");

  // 3. Explicit unknown fieldStates.publishedAt must NOT be upgraded to confirmed even if publishedWindow exists.
  const explicitUnknownWin = job("a", "unk-win", {
    publishedAt: null,
    publishedWindow: {
      precision: "date-only",
      earliest: "2026-06-02T00:00:00Z",
      latest: "2026-06-02T23:59:59.999Z",
      originalText: "2026-06-02",
    },
    fieldStates: { publishedAt: "unknown" },
  });
  const unkWinEng = setup({ a: () => page([explicitUnknownWin]) }, time);
  const unkWinStrict = await run(
    unkWinEng,
    ["a"],
    {},
    { publishedFrom: "2026-06-01T00:00:00Z", unknownPolicy: "strict" },
  );
  assert.equal(unkWinStrict.opportunities.length, 0);

  // 4. Date-only observation + exact observation on same UTC calendar day reconciles to exact window;
  //    date-only on a different day conflicts.
  const dateOnlyRec = job("a", "do-a", {
    publishedAt: "2026-06-01T00:00:00Z",
    publishedWindow: {
      precision: "date-only",
      earliest: "2026-06-01T00:00:00Z",
      latest: "2026-06-01T23:59:59.999Z",
      originalText: "2026-06-01",
    },
    sources: [
      {
        provider: "a",
        postingId: "do-a",
        url: "https://boards.greenhouse.io/acme/jobs/9903",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [
          { field: "publishedAt", excerpt: "2026-06-01", status: "confirmed" },
        ],
      },
    ],
  });
  const exactSameDay = job("b", "do-b", {
    publishedAt: "2026-06-01T18:30:00Z",
    publishedWindow: {
      precision: "exact",
      earliest: "2026-06-01T18:30:00Z",
      latest: "2026-06-01T18:30:00Z",
    },
    sources: [
      {
        provider: "b",
        postingId: "do-b",
        url: "https://boards.greenhouse.io/acme/jobs/9903",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [],
      },
    ],
  });
  const mergedExact = await run(
    setup(
      { a: () => page([dateOnlyRec]), b: () => page([exactSameDay]) },
      time,
    ),
    ["a", "b"],
  );
  assert.equal(
    mergedExact.opportunities[0].job.publishedAt,
    "2026-06-01T18:30:00Z",
  );
  assert.equal(
    mergedExact.opportunities[0].job.publishedWindow?.precision,
    "exact",
  );
});

test("deduplication preserves complementary bounded searchable content without duplicating text or leaking internal content", async () => {
  const { attachSearchableContent, getSearchableContent } =
    await import("@workspace/core");
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/7788";

  const longA = job("a", "sc-a", {
    title: "Staff Platform Engineer",
    excerpt:
      "Long primary description about TypeScript and distributed systems.",
    requiredSkills: null,
    sources: [
      {
        provider: "a",
        postingId: "sc-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  attachSearchableContent(
    longA,
    "Long primary description about TypeScript and distributed systems. " +
      "Platform engineering responsibilities. ".repeat(60),
  );

  const compB = job("b", "sc-b", {
    title: "Staff Platform Engineer",
    excerpt: "Short summary mentioning WebAssembly and GraphQL federation.",
    requiredSkills: null,
    sources: [
      {
        provider: "b",
        postingId: "sc-b",
        url: "https://job-boards.greenhouse.io/acme/jobs/7788",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  attachSearchableContent(
    compB,
    "Platform engineering responsibilities. Short summary mentioning WebAssembly and GraphQL federation.",
  );

  const engine = setup({ a: () => page([longA]), b: () => page([compB]) });
  // Keyword present ONLY in the shorter duplicate source MUST still match includeKeywords!
  const matched = await run(
    engine,
    ["a", "b"],
    {},
    { includeKeywords: ["TypeScript", "WebAssembly"] },
  );
  assert.equal(matched.opportunities.length, 1);
  // Keyword present ONLY in the shorter duplicate source MUST also trigger excludeKeywords!
  const excluded = await run(
    engine,
    ["a", "b"],
    {},
    { excludeKeywords: ["GraphQL"] },
  );
  assert.equal(excluded.opportunities.length, 0);

  // Display excerpt stays clean (longest display excerpt) and raw searchable text never leaks in JSON.
  assert.equal(
    matched.opportunities[0].job.excerpt,
    "Long primary description about TypeScript and distributed systems.",
  );
  assert.ok(!JSON.stringify(matched).includes("WebAssembly"));
  const internalMerged = getSearchableContent(matched.opportunities[0].job);
  assert.ok(internalMerged);
  assert.ok(internalMerged.length <= 32_768);
  assert.match(internalMerged, /WebAssembly/);

  // Equivalent descriptions must NOT be duplicated.
  const dup1 = job("a", "dup-eq-a", {
    title: "Backend Engineer",
    excerpt: "Build resilient Go services.",
    sources: [
      {
        provider: "a",
        postingId: "dup-eq-a",
        url: "https://boards.greenhouse.io/acme/jobs/7789",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const dup2 = job("b", "dup-eq-b", {
    title: "Backend Engineer",
    excerpt: "Build   resilient  go  services.",
    sources: [
      {
        provider: "b",
        postingId: "dup-eq-b",
        url: "https://boards.greenhouse.io/acme/jobs/7789",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  attachSearchableContent(dup1, "Build resilient Go services.");
  attachSearchableContent(dup2, "Build   resilient  go  services.");
  const eqRes = await run(
    setup({ a: () => page([dup1]), b: () => page([dup2]) }),
    ["a", "b"],
  );
  assert.equal(
    getSearchableContent(eqRes.opportunities[0].job),
    "Build resilient Go services.",
  );

  // Even when Source A hits the 32 KiB cap, complementary text from Source B stays bounded <= 32 KiB and searchable!
  const hugeA = job("a", "huge-a", {
    title: "Systems Engineer",
    sources: [
      {
        provider: "a",
        postingId: "huge-a",
        url: "https://boards.greenhouse.io/acme/jobs/7790",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const smallB = job("b", "huge-b", {
    title: "Systems Engineer",
    sources: [
      {
        provider: "b",
        postingId: "huge-b",
        url: "https://boards.greenhouse.io/acme/jobs/7790",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  attachSearchableContent(
    hugeA,
    "Core systems engineering work. ".repeat(1200),
  );
  attachSearchableContent(
    smallB,
    "Unique requirement: Zig and eBPF kernel tracing.",
  );
  const hugeRes = await run(
    setup({ a: () => page([hugeA]), b: () => page([smallB]) }),
    ["a", "b"],
    {},
    { includeKeywords: ["Zig", "eBPF"] },
  );
  assert.equal(hugeRes.opportunities.length, 1);
  assert.ok(
    getSearchableContent(hugeRes.opportunities[0].job).length <= 32_768,
  );
});

test("planned execution enforces request budgets, executes original query across scopes before expanded variants, and reports skipped scopes", async () => {
  const scopes = ["s1", "s2", "s3", "s4", "s5"];
  const dispatched = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "scoped",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      const units = [];
      for (let qi = 0; qi < queries.length; qi++) {
        for (const scope of scopes) {
          units.push({
            id: `${scope}:${qi}`,
            group: scope,
            priority: qi,
            query: queries[qi],
            metadata: { scope, queryIndex: qi },
          });
        }
      }
      return { strategy: "per-scope", groups: scopes, units };
    },
    async searchPage(q, ctx) {
      dispatched.push([ctx.unit.id, q.text, ctx.limit]);
      return page([
        job("scoped", `${ctx.unit.id}-job`, {
          title: `${q.text} (${ctx.unit.group})`,
        }),
      ]);
    },
  });

  // 1. Five scopes with budget=3: dispatches only 3, never increases budget, reports 2 skipped.
  const engine = new SearchEngine(registry);
  const insufficient = await engine.search(
    { query: "Engineer" },
    { providers: ["scoped"], policy: { requestBudget: 3 } },
  );
  assert.equal(insufficient.metadata.status, "partial");
  assert.equal(insufficient.metadata.usage.requests, 3);
  const p3 = insufficient.metadata.providers[0];
  assert.equal(p3.strategy, "per-scope");
  assert.equal(p3.plannedUnits, 5);
  assert.equal(p3.executedUnits, 3);
  assert.equal(p3.skippedUnits, 2);
  assert.equal(p3.stopReason, "budget");
  assert.deepEqual(
    p3.scopes.map((s) => [s.scope, s.status, s.attempts, s.stopReason]),
    [
      ["s1", "complete", 1, "exhausted"],
      ["s2", "complete", 1, "exhausted"],
      ["s3", "complete", 1, "exhausted"],
      ["s4", "skipped", 0, "budget"],
      ["s5", "skipped", 0, "budget"],
    ],
  );
  assert.deepEqual(
    dispatched.map(([id]) => id),
    ["s1:0", "s2:0", "s3:0"],
  );

  // 2. Five scopes + LLM expansion (2 variants = 15 planned units) with budget=7:
  // Round 1 covers all 5 scopes with original query BEFORE any expanded query runs.
  dispatched.length = 0;
  let expanderCalls = 0;
  const expandedEngine = new SearchEngine(registry, undefined, [
    {
      id: "mock",
      async expand() {
        expanderCalls++;
        return { queries: ["Staff Engineer", "Principal Engineer"] };
      },
    },
  ]);
  const withExpansion = await expandedEngine.search(
    { query: "Engineer" },
    {
      providers: ["scoped"],
      llm: { provider: "mock", model: "demo" },
      policy: { requestBudget: 7 },
    },
  );
  assert.equal(expanderCalls, 1);
  assert.equal(withExpansion.metadata.usage.requests, 7);
  assert.deepEqual(
    dispatched.map(([id, text]) => [id, text]),
    [
      ["s1:0", "Engineer"],
      ["s2:0", "Engineer"],
      ["s3:0", "Engineer"],
      ["s4:0", "Engineer"],
      ["s5:0", "Engineer"],
      ["s1:1", "Staff Engineer"],
      ["s2:1", "Staff Engineer"],
    ],
  );
  const p7 = withExpansion.metadata.providers[0];
  assert.equal(p7.plannedUnits, 15);
  assert.equal(p7.executedUnits, 7);
  assert.equal(p7.skippedUnits, 8);
  assert.deepEqual(
    p7.scopes.map((s) => [
      s.scope,
      s.status,
      s.plannedUnits,
      s.executedUnits,
      s.stopReason,
    ]),
    [
      ["s1", "partial", 3, 2, "budget"],
      ["s2", "partial", 3, 2, "budget"],
      ["s3", "partial", 3, 1, "budget"],
      ["s4", "partial", 3, 1, "budget"],
      ["s5", "partial", 3, 1, "budget"],
    ],
  );
});

test("planned execution schedules retries and continuations fairly so one scope cannot starve other scopes", async () => {
  const time = manualClock();
  const order = [];
  const attemptsByUnit = new Map();
  const registry = new ProviderRegistry();
  registry.register({
    id: "fair",
    capabilities: { pagination: true, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["a", "b", "c"],
        units: ["a", "b", "c"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      const id = ctx.unit.id;
      const n = (attemptsByUnit.get(id) ?? 0) + 1;
      attemptsByUnit.set(id, n);
      order.push([id, n, ctx.cursor]);
      // Scope "a" fails transiently on attempt 1 -> must NOT retry ahead of "b" and "c".
      if (id === "a:0" && n === 1) {
        return page([], null, [
          {
            provider: "fair",
            code: "unavailable",
            message: "503",
            retryable: true,
          },
        ]);
      }
      // Scope "b" returns a continuation cursor -> must NOT paginate ahead of "c".
      if (id === "b:0" && ctx.cursor === null) {
        return page([job("fair", "b-1")], "b-p2");
      }
      return page([job("fair", `${id}-${n}`)]);
    },
  });

  const engine = new SearchEngine(registry, time);
  const promise = engine.search(
    { query: "Engineer" },
    { providers: ["fair"], policy: { requestBudget: 5, retries: 1 } },
  );
  await time.advance(500);
  const res = await promise;
  assert.equal(res.metadata.status, "complete");
  // Initial attempts for a, b, c ALL precede a's retry and b's continuation!
  assert.deepEqual(
    order.slice(0, 3).map(([id]) => id),
    ["a:0", "b:0", "c:0"],
  );
  assert.equal(order.length, 5);
  assert.equal(res.metadata.usage.requests, 5);
  assert.equal(res.metadata.usage.retries, 1);
});

test("per-scope candidate pool allocation prevents dominant scope starvation, redistributes unused capacity, and respects global limits", async () => {
  const limitsSeen = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "pool",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["dominant", "sparse", "third", "fourth"],
        units: ["dominant", "sparse", "third", "fourth"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      limitsSeen.push([ctx.unit.group, ctx.limit]);
      if (ctx.unit.group === "dominant") {
        // Upstream ignores limit and returns 20 items; Core must cap at scopeCap!
        return page(
          Array.from({ length: 20 }, (_, i) => job("pool", `dom-${i}`)),
        );
      }
      if (ctx.unit.group === "sparse") {
        // Returns only 1 item -> unused capacity redistributed to third and fourth!
        return page([job("pool", "sparse-0")]);
      }
      return page(
        Array.from({ length: ctx.limit }, (_, i) =>
          job("pool", `${ctx.unit.group}-${i}`),
        ),
      );
    },
  });

  const engine = new SearchEngine(registry);
  const res = await engine.search(
    { query: "Engineer" },
    {
      providers: ["pool"],
      policy: {
        requestBudget: 4,
        maxCandidates: 12,
        maxCandidatesPerProvider: 12,
        providerPageSize: 25,
        maxResults: 25,
      },
    },
  );
  // dominant gets ceil(12/4)=3 (capped even though upstream returned 20).
  // sparse gets ceil(9/3)=3, returns 1 -> remaining=8.
  // third gets ceil(8/2)=4, returns 4 -> remaining=4.
  // fourth gets ceil(4/1)=4, returns 4 -> total=12.
  assert.deepEqual(limitsSeen, [
    ["dominant", 3],
    ["sparse", 3],
    ["third", 4],
    ["fourth", 4],
  ]);
  const p = res.metadata.providers[0];
  assert.equal(p.valid, 12);
  assert.deepEqual(
    p.scopes.map((s) => [s.scope, s.valid, s.stopReason]),
    [
      ["dominant", 3, "candidate-limit"],
      ["sparse", 1, "exhausted"],
      ["third", 4, "exhausted"],
      ["fourth", 4, "exhausted"],
    ],
  );
});

test("multi-provider shared totalRequestBudget bounds planned execution across providers fairly", async () => {
  const calls = [];
  const makeScoped = (id) => ({
    id,
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3", "s4"],
        units: ["s1", "s2", "s3", "s4"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      calls.push(`${id}:${ctx.unit.group}`);
      return page([job(id, `${ctx.unit.group}-1`)]);
    },
  });
  const registry = new ProviderRegistry();
  registry.register(makeScoped("alpha"));
  registry.register(makeScoped("beta"));
  const engine = new SearchEngine(registry);
  const res = await engine.search(
    { query: "Engineer" },
    {
      providers: ["alpha", "beta"],
      policy: { concurrency: 2, requestBudget: 4, totalRequestBudget: 5 },
    },
  );
  assert.equal(calls.length, 5);
  assert.equal(res.metadata.usage.requests, 5);
  assert.equal(res.metadata.status, "partial");
  assert.ok(res.metadata.providers.every((p) => p.attempts >= 2));
  assert.ok(
    res.metadata.providers.some((p) =>
      p.scopes.some((s) => s.status === "skipped" && s.stopReason === "budget"),
    ),
  );
});

test("scope-level failures isolate unrelated scopes while provider-wide failures (401/402/exhausted 429) stop remaining scopes", async () => {
  // 1. Scope-level failure (unavailable on s2) preserves s1 and s3 results.
  const r1 = new ProviderRegistry();
  r1.register({
    id: "iso",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3"],
        units: ["s1", "s2", "s3"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      if (ctx.unit.group === "s2") {
        return page([], null, [
          {
            provider: "iso",
            code: "unavailable",
            message: "503",
            retryable: false,
          },
        ]);
      }
      return page([job("iso", `${ctx.unit.group}-1`)]);
    },
  });
  const isoRes = await new SearchEngine(r1).search(
    { query: "Engineer" },
    { providers: ["iso"], policy: { requestBudget: 3, retries: 0 } },
  );
  assert.equal(isoRes.metadata.status, "partial");
  assert.equal(isoRes.opportunities.length, 2);
  assert.deepEqual(
    isoRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.stopReason,
    ]),
    [
      ["s1", "complete", "exhausted"],
      ["s2", "failed", "error"],
      ["s3", "complete", "exhausted"],
    ],
  );
  assert.equal(isoRes.errors[0].scope, "s2");

  // 2. Provider-wide non-retryable quota exhaustion (HTTP 402 -> non-retryable rate-limited) on s2 stops s3 & s4 while preserving s1.
  let quotaCalls = 0;
  const r2 = new ProviderRegistry();
  r2.register({
    id: "quota",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3", "s4"],
        units: ["s1", "s2", "s3", "s4"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      quotaCalls++;
      if (ctx.unit.group === "s2") {
        return page([], null, [
          {
            provider: "quota",
            code: "rate-limited",
            message: "402",
            retryable: false,
          },
        ]);
      }
      return page([job("quota", `${ctx.unit.group}-1`)]);
    },
  });
  const quotaRes = await new SearchEngine(r2).search(
    { query: "Engineer" },
    { providers: ["quota"], policy: { requestBudget: 4, retries: 1 } },
  );
  assert.equal(quotaCalls, 2);
  assert.equal(quotaRes.metadata.status, "partial");
  assert.equal(quotaRes.opportunities.length, 1);
  assert.deepEqual(
    quotaRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.attempts,
      s.stopReason,
    ]),
    [
      ["s1", "complete", 1, "exhausted"],
      ["s2", "failed", 1, "error"],
      ["s3", "skipped", 0, "error"],
      ["s4", "skipped", 0, "error"],
    ],
  );

  // 3. Unauthorized stops immediately on s1 without dispatching s2 or s3.
  let authCalls = 0;
  const r3 = new ProviderRegistry();
  r3.register({
    id: "unauth",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3"],
        units: ["s1", "s2", "s3"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage() {
      authCalls++;
      return {
        opportunities: [],
        nextCursor: null,
        errors: [
          {
            provider: "unauth",
            code: "unauthorized",
            message: "401",
            retryable: false,
          },
        ],
        usage: { ...usage, requests: 0 },
      };
    },
  });
  const authRes = await new SearchEngine(r3).search(
    { query: "Engineer" },
    { providers: ["unauth"], policy: { requestBudget: 3 } },
  );
  assert.equal(authCalls, 1);
  assert.equal(authRes.metadata.status, "failed");
  assert.equal(authRes.metadata.usage.requests, 0);
  assert.deepEqual(
    authRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.stopReason,
    ]),
    [
      ["s1", "failed", "unauthorized"],
      ["s2", "skipped", "unauthorized"],
      ["s3", "skipped", "unauthorized"],
    ],
  );
});

test("cancellation and deadlines stop queued execution units while preserving earlier results and accounting timed-out requests", async () => {
  // 1. Caller cancellation after s1 completes stops s2 and s3.
  const controller = new AbortController();
  const dispatched = [];
  const r1 = new ProviderRegistry();
  r1.register({
    id: "cancel",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3"],
        units: ["s1", "s2", "s3"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      dispatched.push(ctx.unit.group);
      if (ctx.unit.group === "s1") {
        return page([job("cancel", "s1-1")]);
      }
      if (ctx.unit.group === "s2") {
        controller.abort();
        return new Promise(() => {});
      }
      return page([job("cancel", `${ctx.unit.group}-1`)]);
    },
  });
  const cancelRes = await new SearchEngine(r1).search(
    { query: "Engineer" },
    {
      providers: ["cancel"],
      signal: controller.signal,
      policy: { requestBudget: 3 },
    },
  );
  assert.deepEqual(dispatched, ["s1", "s2"]);
  assert.equal(cancelRes.opportunities.length, 1);
  assert.equal(cancelRes.metadata.usage.requests, 2);
  assert.equal(cancelRes.metadata.providers[0].stopReason, "cancelled");
  assert.deepEqual(
    cancelRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.stopReason,
    ]),
    [
      ["s1", "complete", "exhausted"],
      ["s2", "failed", "cancelled"],
      ["s3", "skipped", "cancelled"],
    ],
  );

  // 2. Per-request timeout on s2 is accounted for in usage.requests while deadline prevents s3.
  const time = manualClock();
  const deadlineDispatched = [];
  const r2 = new ProviderRegistry();
  r2.register({
    id: "slow",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3"],
        units: ["s1", "s2", "s3"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      deadlineDispatched.push(ctx.unit.group);
      if (ctx.unit.group === "s1") return page([job("slow", "s1-1")]);
      // Hang until aborted by timeout/deadline.
      return new Promise(() => {});
    },
  });
  const slowEngine = new SearchEngine(r2, time);
  const slowPromise = slowEngine.search(
    { query: "Engineer" },
    {
      providers: ["slow"],
      policy: { requestBudget: 3, timeoutMs: 100, deadlineMs: 100, retries: 0 },
    },
  );
  await time.advance(150);
  const slowRes = await slowPromise;
  assert.deepEqual(deadlineDispatched, ["s1", "s2"]);
  assert.equal(slowRes.opportunities.length, 1);
  assert.equal(slowRes.metadata.usage.requests, 2);
  assert.equal(slowRes.metadata.providers[0].stopReason, "deadline");
  assert.equal(slowRes.metadata.providers[0].scopes[2].status, "skipped");
  assert.equal(slowRes.metadata.providers[0].scopes[2].stopReason, "deadline");
});

test("duplicate opportunities discovered across multiple scopes merge cleanly without inflating reliability and rank identically regardless of scope order", async () => {
  const runWithOrder = async (scopeOrder) => {
    const registry = new ProviderRegistry();
    registry.register({
      id: "exa",
      capabilities: { pagination: false, filters: [] },
      planExecution({ queries }) {
        return {
          strategy: "per-scope",
          groups: scopeOrder,
          units: scopeOrder.map((scope) => ({
            id: `${scope}:0`,
            group: scope,
            priority: 0,
            query: queries[0],
          })),
        };
      },
      async searchPage(_, ctx) {
        const sharedAts = job("exa", "gh-100", {
          title: "Senior Frontend Engineer",
          applicationUrl: "https://boards.greenhouse.io/acme/jobs/100",
          sources: [
            {
              provider: "exa",
              postingId: "gh-100",
              url: "https://boards.greenhouse.io/acme/jobs/100",
              retrievedAt: "2026-06-02T00:00:00Z",
              evidence: [
                {
                  field: "discovery_scope",
                  excerpt: ctx.unit.group,
                  status: "confirmed",
                },
              ],
            },
          ],
        });
        const uniqueItem = job("exa", `${ctx.unit.group}-only`, {
          title: `Frontend Engineer (${ctx.unit.group})`,
          sources: [
            {
              provider: "exa",
              postingId: `${ctx.unit.group}-only`,
              url: `https://example.org/jobs/${ctx.unit.group}-only`,
              retrievedAt: "2026-06-02T00:00:00Z",
              evidence: [
                {
                  field: "discovery_scope",
                  excerpt: ctx.unit.group,
                  status: "confirmed",
                },
              ],
            },
          ],
        });
        return page([sharedAts, uniqueItem]);
      },
    });
    return new SearchEngine(registry).search(
      { query: "Senior Frontend Engineer" },
      { providers: ["exa"], policy: { requestBudget: 3 } },
    );
  };

  const singleScope = await runWithOrder(["ats"]);
  const forward = await runWithOrder(["ats", "career-sites", "community"]);
  const reversed = await runWithOrder(["community", "career-sites", "ats"]);

  // Shared ATS posting is merged into 1 unique opportunity (1 shared + 3 unique = 4 total).
  assert.equal(forward.opportunities.length, 4);
  assert.equal(reversed.opportunities.length, 4);
  // Repeated discovery across 3 scopes must NOT inflate score vs discovering it in 1 scope!
  const sharedSingle = singleScope.opportunities.find(
    (o) =>
      o.job.applicationUrl === "https://boards.greenhouse.io/acme/jobs/100",
  );
  const sharedMulti = forward.opportunities.find(
    (o) =>
      o.job.applicationUrl === "https://boards.greenhouse.io/acme/jobs/100",
  );
  assert.equal(sharedMulti.score, sharedSingle.score);
  assert.deepEqual(sharedMulti.contributions, sharedSingle.contributions);
  // Final ranking & scores are completely invariant to scope execution order!
  assert.deepEqual(
    forward.opportunities.map((o) => [o.job.title, o.score]),
    reversed.opportunities.map((o) => [o.job.title, o.score]),
  );
});

test("planning rejects uncontrolled execution-unit amplification exceeding EXECUTION_LIMITS", async () => {
  const registry = new ProviderRegistry();
  registry.register({
    id: "amplified",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        units: Array.from({ length: 51 }, (_, i) => ({
          id: `u:${i}`,
          group: `g${i}`,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage() {
      return page();
    },
  });
  const engine = new SearchEngine(registry);
  assert.throws(
    () => engine.plan({ query: "Engineer" }, { providers: ["amplified"] }),
    /Invalid provider execution plan|exceeds maximum unit limit/,
  );
});

test("planned execution honors Retry-After on HTTP 429 and stops remaining scopes when rate-limit retries are exhausted", async () => {
  const time = manualClock();
  const timestamps = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "rl",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3"],
        units: ["s1", "s2", "s3"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      timestamps.push([ctx.unit.group, time.monotonic()]);
      return page([], null, [
        {
          provider: "rl",
          code: "rate-limited",
          message: "429",
          retryable: true,
          retryAfterMs: 400,
        },
      ]);
    },
  });

  const engine = new SearchEngine(registry, time);
  const promise = engine.search(
    { query: "Engineer" },
    { providers: ["rl"], policy: { requestBudget: 5, retries: 1 } },
  );
  await time.advance(1000);
  const res = await promise;
  // s1 fails with 429 (Retry-After 400ms) -> provider backoff holds all dispatches until >= 400ms.
  // After 400ms, next attempt also fails 429 -> once retries exhausted, remaining scopes are skipped!
  assert.ok(timestamps.length >= 2);
  assert.ok(timestamps[1][1] - timestamps[0][1] >= 400);
  assert.equal(res.metadata.status, "failed");
  assert.equal(res.metadata.providers[0].stopReason, "error");
  assert.ok(
    res.metadata.providers[0].scopes.some(
      (s) => s.status === "skipped" && s.stopReason === "error",
    ),
  );
});
