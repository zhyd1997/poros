import assert from "node:assert/strict";
import test from "node:test";
import {
  usage,
  page,
  job,
  setup,
  run,
  deferred,
  tick,
  manualClock,
} from "./engine-helpers.mjs";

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
