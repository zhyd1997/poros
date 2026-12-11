#!/usr/bin/env node
/**
 * Offline performance baseline harness for Poros v0.3.4.
 *
 * Uses synthetic in-process providers only — zero paid upstream calls.
 * Reports wall-clock percentiles and request/result counts. Does not invent
 * Cloudflare CPU/memory metrics that this Node harness cannot observe.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  ProviderRegistry,
  SearchEngine,
  executionProfiles,
} from "@workspace/core";
import { projectSearchResult } from "@workspace/agent-runtime";

const SAMPLE_SIZE = Number(process.env.POROS_BENCH_SAMPLES ?? 30);
const COMMIT = process.env.POROS_GIT_SHA ?? process.env.GITHUB_SHA ?? "unknown";

const usage = {
  requests: 1,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
};

function job(provider, id, fields = {}) {
  return {
    title: fields.title ?? `Engineer ${id}`,
    company: fields.company ?? "Acme",
    excerpt: fields.excerpt ?? `Role ${id} `.repeat(fields.excerptRepeat ?? 4),
    locations: fields.locations ?? ["Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-12-01T00:00:00.000Z",
    applicationUrl:
      fields.applicationUrl ?? `https://boards.greenhouse.io/acme/jobs/${id}`,
    visaSponsorship: null,
    timezones: null,
    seniority: "senior",
    language: fields.language ?? "en",
    sources: [
      {
        provider,
        postingId: String(id),
        url: fields.url ?? `https://boards.greenhouse.io/acme/jobs/${id}`,
        retrievedAt: "2026-12-07T00:00:00.000Z",
        evidence: [],
      },
    ],
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: sorted.length,
    minMs: sorted[0] ?? null,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted[sorted.length - 1] ?? null,
  };
}

function makeEngine(providerDefs) {
  const registry = new ProviderRegistry();
  for (const def of providerDefs) {
    registry.register({
      id: def.id,
      capabilities: { pagination: false, filters: [] },
      searchPage: def.searchPage,
    });
  }
  return new SearchEngine(registry);
}

const scenarios = {
  "single-provider": {
    providers: ["fast"],
    build() {
      return makeEngine([
        {
          id: "fast",
          searchPage: async () => ({
            opportunities: [job("fast", 1), job("fast", 2)],
            nextCursor: null,
            errors: [],
            usage,
          }),
        },
      ]);
    },
  },
  "multi-provider": {
    providers: ["fast", "slow"],
    build() {
      return makeEngine([
        {
          id: "fast",
          searchPage: async () => ({
            opportunities: [job("fast", 1)],
            nextCursor: null,
            errors: [],
            usage,
          }),
        },
        {
          id: "slow",
          searchPage: async () => {
            await new Promise((r) => setTimeout(r, 5));
            return {
              opportunities: [job("slow", 2)],
              nextCursor: null,
              errors: [],
              usage,
            };
          },
        },
      ]);
    },
  },
  "provider-timeout-partial": {
    providers: ["fast", "hang"],
    build() {
      return makeEngine([
        {
          id: "fast",
          searchPage: async () => ({
            opportunities: [job("fast", 1)],
            nextCursor: null,
            errors: [],
            usage,
          }),
        },
        {
          id: "hang",
          searchPage: async (_q, ctx) => {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, 60_000);
              ctx.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  reject(ctx.signal.reason ?? new Error("aborted"));
                },
                { once: true },
              );
            });
            return {
              opportunities: [],
              nextCursor: null,
              errors: [],
              usage,
            };
          },
        },
      ]);
    },
    policy: { timeoutMs: 20, deadlineMs: 200, retries: 0 },
  },
  "large-result-set": {
    providers: ["bulk"],
    build() {
      const opportunities = Array.from({ length: 80 }, (_, i) =>
        job("bulk", i + 1, { excerptRepeat: 12 }),
      );
      return makeEngine([
        {
          id: "bulk",
          searchPage: async () => ({
            opportunities,
            nextCursor: null,
            errors: [],
            usage,
          }),
        },
      ]);
    },
    policy: { maxResults: 50, requestBudget: 1 },
  },
  "high-duplicates": {
    providers: ["a", "b"],
    build() {
      const shared = job("a", 7);
      return makeEngine([
        {
          id: "a",
          searchPage: async () => ({
            opportunities: [shared, job("a", 8)],
            nextCursor: null,
            errors: [],
            usage,
          }),
        },
        {
          id: "b",
          searchPage: async () => ({
            opportunities: [
              {
                ...shared,
                sources: [
                  {
                    provider: "b",
                    url: shared.applicationUrl,
                    retrievedAt: "2026-12-07T00:00:01.000Z",
                    evidence: [],
                  },
                ],
              },
              job("b", 9),
            ],
            nextCursor: null,
            errors: [],
            usage,
          }),
        },
      ]);
    },
  },
  "multilingual-compact": {
    providers: ["zh"],
    build() {
      return makeEngine([
        {
          id: "zh",
          searchPage: async () => ({
            opportunities: [
              job("zh", 1, {
                title: "高级前端工程师",
                company: "示例科技",
                excerpt: "负责 React 与 TypeScript 平台建设。".repeat(8),
                language: "zh",
              }),
            ],
            nextCursor: null,
            errors: [],
            usage,
          }),
        },
      ]);
    },
    projection: "compact",
  },
};

async function runScenario(name, scenario) {
  const engine = scenario.build();
  const samples = [];
  let lastResult = null;
  for (let i = 0; i < SAMPLE_SIZE; i++) {
    const started = performance.now();
    const result = await engine.search(
      { query: "Engineer" },
      {
        providers: scenario.providers,
        policy: scenario.policy ?? { timeoutMs: 1000, deadlineMs: 5000 },
      },
    );
    lastResult = scenario.projection
      ? projectSearchResult(result, scenario.projection)
      : result;
    samples.push(performance.now() - started);
  }

  const payloadBytes = Buffer.byteLength(JSON.stringify(lastResult), "utf8");
  return {
    scenario: name,
    latency: summarize(samples),
    opportunities: lastResult?.opportunities.length ?? 0,
    requests: lastResult?.metadata.usage.requests ?? 0,
    retries: lastResult?.metadata.usage.retries ?? 0,
    status: lastResult?.metadata.status,
    payloadBytes,
    fixtureHash: createHash("sha256")
      .update(name + String(SAMPLE_SIZE))
      .digest("hex")
      .slice(0, 12),
  };
}

async function evaluateProfiles() {
  const bytes = readFileSync(new URL("./quality-corpus.json", import.meta.url));
  const corpus = JSON.parse(bytes);
  const dcg = (grades) =>
    grades.reduce(
      (sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2),
      0,
    );
  const evaluations = [];
  for (const [profile, preset] of Object.entries(executionProfiles)) {
    const providers = Object.keys(corpus.feeds).slice(0, preset.providers);
    const registry = new ProviderRegistry();
    for (const id of providers) {
      registry.register({
        id,
        capabilities: { pagination: false, filters: [] },
        searchPage: async () => ({
          opportunities: corpus.feeds[id].map(
            ([key, title, date, availability]) => ({
              ...job(id, key, { title }),
              publishedAt: date + "T00:00:00Z",
              listingAvailability: availability,
            }),
          ),
          nextCursor: null,
          errors: [],
          usage,
        }),
      });
    }
    const engine = new SearchEngine(registry, {
      now: () => Date.parse(corpus.asOf),
      monotonic: () => 0,
      random: () => 0,
      schedule: (cb, ms) => {
        const timer = setTimeout(cb, ms);
        return () => clearTimeout(timer);
      },
    });
    const samples = [];
    let result, payloadBytes;
    for (let i = 0; i < SAMPLE_SIZE; i++) {
      const start = performance.now();
      result = await engine.search(
        { query: corpus.query },
        {
          providers,
          policy: {
            maxResults: preset.maxResults,
            retries: preset.retries,
            totalRequestBudget: preset.totalRequestBudget,
          },
        },
      );
      payloadBytes = Buffer.byteLength(
        JSON.stringify(projectSearchResult(result, preset.projection)),
      );
      samples.push(performance.now() - start);
    }
    const ranked = result.opportunities.map(({ job }) => ({
      job,
      key: new URL(job.applicationUrl).pathname.split("/").at(-1),
    }));
    const grades = ranked.map(({ key }) => corpus.judgments[key].grade);
    const allGrades = Object.values(corpus.judgments).map((j) => j.grade);
    const relevant = grades.filter((g) => g > 0).length;
    const pairs = (n) => (n * (n - 1)) / 2;
    let predictedPairs = 0,
      truePairs = 0;
    for (const { job } of ranked) {
      predictedPairs += pairs(job.sources.length);
      for (const [i, a] of job.sources.entries())
        for (const b of job.sources.slice(i + 1))
          if (a.postingId === b.postingId) truePairs++;
    }
    const rows = providers.flatMap((p) => corpus.feeds[p]);
    const referencePairs = Object.keys(corpus.judgments).reduce(
      (n, k) => n + pairs(rows.filter((r) => r[0] === k).length),
      0,
    );
    const ratio = (n, d) => (d ? n / d : null);
    evaluations.push({
      profile,
      providers,
      preset,
      precision: ratio(relevant, grades.length),
      recall: ratio(relevant, allGrades.filter((g) => g > 0).length),
      ndcg: ratio(
        dcg(grades),
        dcg(allGrades.sort((a, b) => b - a).slice(0, preset.maxResults)),
      ),
      freshnessAccuracy: ratio(
        ranked.filter(
          ({ job, key }) =>
            job.publishedAt &&
            Date.parse(job.publishedAt) >= Date.parse(corpus.freshSince) ===
              corpus.judgments[key].fresh,
        ).length,
        ranked.length,
      ),
      availabilityAccuracy: ratio(
        ranked.filter(
          ({ job, key }) =>
            job.listingAvailability === corpus.judgments[key].availability,
        ).length,
        ranked.length,
      ),
      unknownAvailability: ranked.filter(
        ({ job }) => job.listingAvailability === "unknown",
      ).length,
      duplicatePrecision: ratio(truePairs, predictedPairs),
      duplicateRecall: ratio(truePairs, referencePairs),
      providerCoverage:
        new Set(ranked.flatMap(({ job }) => job.sources.map((s) => s.provider)))
          .size / Object.keys(corpus.feeds).length,
      payloadBytes,
      estimatedTokens: Math.ceil(payloadBytes / 4),
      requests: result.metadata.usage.requests,
      fixtureCostUnits: result.metadata.usage.requests,
      latency: summarize(samples),
    });
  }
  return {
    datasetVersion: corpus.version,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    synthetic: true,
    evaluations,
  };
}

async function main() {
  const results = [];
  for (const [name, scenario] of Object.entries(scenarios)) {
    results.push(await runScenario(name, scenario));
  }

  const report = {
    kind: "poros-offline-bench",
    measured: true,
    estimates: [
      "quality.evaluations.estimatedTokens",
      "quality.evaluations.fixtureCostUnits",
    ],
    quality: await evaluateProfiles(),
    environment: {
      runtime: "node",
      nodeVersion: process.version,
      commitSha: COMMIT,
      sampleSize: SAMPLE_SIZE,
      note: "Wall-clock only. CPU/memory and Cloudflare Worker metrics are not measured here.",
    },
    results,
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
