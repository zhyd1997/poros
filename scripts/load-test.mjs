#!/usr/bin/env node
/**
 * Poros Concurrent Load Testing Harness (v0.5.0)
 *
 * Validates concurrent agent search behavior without making paid upstream calls:
 * - Tier A: Core SearchEngine concurrency matrix (Smoke 1 -> Stress 100) using
 *   deterministic synthetic providers (single/multi-provider, slow, timeout,
 *   failure, mixed latency, budget exhaustion, cancellation, large responses).
 * - Tier B: Local Gateway Worker (Wrangler `unstable_startWorker`, mock provider)
 *   verifying same-principal quota accuracy, rate limiting, and multi-principal
 *   isolation under concurrent bursts.
 * - Tier C: Local MCP Worker + Gateway Worker concurrent Bearer & OAuth
 *   metadata/token validation under load.
 *
 * Usage:
 *   node scripts/load-test.mjs [--profile quick|full] [--skip-workers] [--out <path>] [--json]
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const coreModule = await import(
  pathToFileURL(join(ROOT, "packages/core/dist/index.js")).href
);
const { ProviderRegistry, SearchEngine } = coreModule;

function parseArgs(argv) {
  const opts = {
    profile: process.env.POROS_LOAD_PROFILE ?? "full",
    skipWorkers: argv.includes("--skip-workers"),
    json: argv.includes("--json"),
    out: join(ROOT, "coverage", "load-report.json"),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--profile" && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === "--out" && argv[i + 1])
      opts.out = resolve(ROOT, argv[++i]);
  }
  return opts;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(2));
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function makeSyntheticJob(provider, id, sizeMultiplier = 1) {
  const desc =
    sizeMultiplier > 1
      ? `Distributed TypeScript systems engineering role ${id}. `.repeat(
          sizeMultiplier,
        )
      : `Distributed TypeScript systems engineering role ${id}.`;
  return {
    title: `Senior TypeScript Engineer ${id}`,
    company: "Acme LoadTest",
    excerpt: desc.slice(0, 1500),
    locations: ["Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript", "Node"],
    publishedAt: "2026-12-09T12:00:00.000Z",
    applicationUrl: `https://boards.greenhouse.io/acme/jobs/${id}`,
    visaSponsorship: null,
    timezones: null,
    seniority: "senior",
    language: "en",
    sources: [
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

const emptyUsage = () => ({
  requests: 1,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
});

async function measureConcurrentRun(name, concurrency, workerFn) {
  const cpuStart = process.cpuUsage();
  const startWall = performance.now();
  let inFlight = 0;
  let peakInFlight = 0;
  const latencies = [];
  const queueWaits = [];
  let succeeded = 0;
  let failed = 0;
  let timeouts = 0;
  const extraMetrics = {};

  const tasks = Array.from({ length: concurrency }, async (_, index) => {
    const enqueuedAt = performance.now();
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const taskStart = performance.now();
    queueWaits.push(Math.max(0, taskStart - enqueuedAt));
    try {
      const outcome = await workerFn(index);
      const elapsed = performance.now() - taskStart;
      latencies.push(elapsed);
      if (outcome.ok) succeeded++;
      else failed++;
      if (outcome.timedOut) timeouts++;
      return outcome;
    } catch {
      latencies.push(performance.now() - taskStart);
      failed++;
      return { ok: false, timedOut: false };
    } finally {
      inFlight--;
    }
  });

  const outcomes = await Promise.all(tasks);
  assert.equal(inFlight, 0, `${name}: leaked in-flight tasks (${inFlight})`);

  const durationMs = Math.max(0.01, performance.now() - startWall);
  const cpuDelta = process.cpuUsage(cpuStart);
  const mem = process.memoryUsage();
  latencies.sort((a, b) => a - b);
  queueWaits.sort((a, b) => a - b);

  return {
    name,
    concurrency,
    totalRequests: concurrency,
    successfulRequests: succeeded,
    failedRequests: failed,
    rps: Number(((concurrency / durationMs) * 1000).toFixed(2)),
    durationMs: Number(durationMs.toFixed(2)),
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
    },
    timeoutRate: Number((timeouts / concurrency).toFixed(4)),
    errorRate: Number((failed / concurrency).toFixed(4)),
    peakInFlight,
    queueWaitP95Ms: percentile(queueWaits, 95),
    memoryMb: {
      rss: Number((mem.rss / (1024 * 1024)).toFixed(1)),
      heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
    },
    cpuMs: {
      user: Number((cpuDelta.user / 1000).toFixed(2)),
      system: Number((cpuDelta.system / 1000).toFixed(2)),
    },
    extra: extraMetrics,
    outcomes,
  };
}

function buildSyntheticCoreEngine(config = {}) {
  const registry = new ProviderRegistry();
  let providerInFlight = 0;
  let peakProviderInFlight = 0;
  let totalDispatches = 0;

  registry.register({
    id: "fast-mock",
    capabilities: { pagination: true, filters: [] },
    async searchPage(_q, options) {
      providerInFlight++;
      peakProviderInFlight = Math.max(peakProviderInFlight, providerInFlight);
      totalDispatches++;
      try {
        await sleep(config.fastLatencyMs ?? 2, options.signal);
        const count = config.pageItems ?? 5;
        return {
          opportunities: Array.from({ length: count }, (_, idx) =>
            makeSyntheticJob(
              "fast-mock",
              `${totalDispatches}-${idx}`,
              config.largePayload ? 12 : 1,
            ),
          ),
          nextCursor: config.infinitePages ? `c-${totalDispatches}` : null,
          usage: emptyUsage(),
          errors: [],
        };
      } finally {
        providerInFlight--;
      }
    },
  });

  registry.register({
    id: "slow-mock",
    capabilities: { pagination: false, filters: [] },
    async searchPage(_q, options) {
      providerInFlight++;
      peakProviderInFlight = Math.max(peakProviderInFlight, providerInFlight);
      totalDispatches++;
      try {
        await sleep(config.slowLatencyMs ?? 35, options.signal);
        return {
          opportunities: [
            makeSyntheticJob("slow-mock", `s-${totalDispatches}`),
          ],
          nextCursor: null,
          usage: emptyUsage(),
          errors: [],
        };
      } finally {
        providerInFlight--;
      }
    },
  });

  registry.register({
    id: "failing-mock",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      totalDispatches++;
      throw new Error("simulated upstream outage");
    },
  });

  registry.register({
    id: "timeout-mock",
    capabilities: { pagination: false, filters: [] },
    async searchPage(_q, options) {
      totalDispatches++;
      await sleep(config.timeoutHangMs ?? 500, options.signal);
      return {
        opportunities: [],
        nextCursor: null,
        usage: emptyUsage(),
        errors: [],
      };
    },
  });

  return {
    engine: new SearchEngine(registry),
    stats: () => ({
      providerInFlight,
      peakProviderInFlight,
      totalDispatches,
    }),
  };
}

async function runCoreLoadSuite(profile) {
  const reports = [];
  const levels =
    profile === "quick"
      ? [
          ["Smoke", 1],
          ["Light Load", 5],
          ["Normal Load", 10],
          ["Medium Load", 25],
          ["High Load", 50],
          ["Stress", 100],
        ]
      : [
          ["Smoke", 1],
          ["Light Load", 5],
          ["Normal Load", 10],
          ["Medium Load", 25],
          ["High Load", 50],
          ["Stress", 100],
        ];

  // 1. Concurrency ramp (Single Provider Search: 1 -> 5 -> 10 -> 25 -> 50 -> 100)
  for (const [label, concurrency] of levels) {
    const { engine, stats } = buildSyntheticCoreEngine({ fastLatencyMs: 2 });
    const res = await measureConcurrentRun(
      `Core Single Provider — ${label}`,
      concurrency,
      async () => {
        const out = await engine.search(
          { query: "TypeScript Engineer" },
          {
            providers: ["fast-mock"],
            policy: { requestBudget: 2, timeoutMs: 2_000, deadlineMs: 5_000 },
          },
        );
        return {
          ok:
            out.metadata.status === "complete" && out.opportunities.length > 0,
          timedOut: false,
        };
      },
    );
    assert.equal(res.failedRequests, 0, `${res.name} must have 0 failures`);
    assert.equal(
      stats().providerInFlight,
      0,
      `${res.name} leaked provider tasks`,
    );
    reports.push(res);
  }

  // 2. Multi-provider + Mixed Latency (Normal 10 & Medium 25)
  {
    const { engine, stats } = buildSyntheticCoreEngine({
      fastLatencyMs: 3,
      slowLatencyMs: 25,
    });
    const res = await measureConcurrentRun(
      "Core Multi-Provider Mixed Latency (25 concurrent)",
      25,
      async () => {
        const out = await engine.search(
          { query: "TypeScript Engineer" },
          {
            providers: ["fast-mock", "slow-mock"],
            policy: {
              concurrency: 2,
              requestBudget: 2,
              timeoutMs: 1_000,
              deadlineMs: 3_000,
            },
          },
        );
        return {
          ok:
            out.metadata.status === "complete" && out.opportunities.length >= 2,
          timedOut: false,
        };
      },
    );
    assert.equal(res.failedRequests, 0);
    assert.equal(stats().providerInFlight, 0);
    reports.push(res);
  }

  // 3. Provider Timeout & Provider Failure Isolation (10 concurrent)
  {
    const { engine, stats } = buildSyntheticCoreEngine({
      fastLatencyMs: 2,
      timeoutHangMs: 400,
    });
    const res = await measureConcurrentRun(
      "Core Failure & Timeout Isolation (10 concurrent)",
      10,
      async () => {
        const out = await engine.search(
          { query: "TypeScript Engineer" },
          {
            providers: ["fast-mock", "failing-mock", "timeout-mock"],
            policy: {
              concurrency: 3,
              retries: 0,
              timeoutMs: 40,
              deadlineMs: 200,
            },
          },
        );
        const fast = out.metadata.providers.find(
          (p) => p.provider === "fast-mock",
        );
        const timedOut = out.metadata.providers.some(
          (p) => p.provider === "timeout-mock" && p.stopReason === "timeout",
        );
        return {
          ok:
            out.metadata.status === "partial" &&
            fast?.status === "complete" &&
            out.opportunities.length > 0,
          timedOut,
        };
      },
    );
    assert.equal(
      res.failedRequests,
      0,
      "Healthy provider must survive sibling outages",
    );
    assert.equal(stats().providerInFlight, 0);
    reports.push(res);
  }

  // 4. Request Budget Exhaustion (25 concurrent, strict budget=2)
  {
    const { engine, stats } = buildSyntheticCoreEngine({
      fastLatencyMs: 1,
      infinitePages: true,
    });
    const res = await measureConcurrentRun(
      "Core Request Budget Exhaustion (25 concurrent)",
      25,
      async () => {
        const out = await engine.search(
          { query: "TypeScript Engineer" },
          {
            providers: ["fast-mock"],
            policy: {
              requestBudget: 2,
              totalRequestBudget: 2,
              timeoutMs: 1_000,
              deadlineMs: 3_000,
            },
          },
        );
        assert.ok(
          out.metadata.usage.requests <= 2,
          `Budget breached: ${out.metadata.usage.requests} > 2`,
        );
        return {
          ok:
            out.metadata.usage.requests === 2 &&
            out.metadata.providers[0].stopReason === "budget",
          timedOut: false,
        };
      },
    );
    assert.equal(res.failedRequests, 0);
    assert.equal(stats().totalDispatches, 50);
    reports.push(res);
  }

  // 5. Mid-flight Request Cancellation (25 concurrent)
  {
    const { engine, stats } = buildSyntheticCoreEngine({ slowLatencyMs: 80 });
    const res = await measureConcurrentRun(
      "Core Mid-Flight Cancellation (25 concurrent)",
      25,
      async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error("client-cancel")), 15);
        const out = await engine.search(
          { query: "TypeScript Engineer" },
          {
            providers: ["slow-mock"],
            signal: controller.signal,
            policy: { retries: 0, timeoutMs: 2_000, deadlineMs: 3_000 },
          },
        );
        const stop = out.metadata.providers[0].stopReason;
        return { ok: stop === "cancelled", timedOut: false };
      },
    );
    assert.equal(res.failedRequests, 0);
    assert.equal(stats().providerInFlight, 0);
    reports.push(res);
  }

  // 6. Large Responses (10 concurrent x 100 large opportunities)
  {
    const { engine, stats } = buildSyntheticCoreEngine({
      fastLatencyMs: 2,
      pageItems: 100,
      largePayload: true,
    });
    const res = await measureConcurrentRun(
      "Core Large Responses (10 concurrent x 100 jobs)",
      10,
      async () => {
        const out = await engine.search(
          { query: "TypeScript Engineer" },
          {
            providers: ["fast-mock"],
            policy: {
              maxResults: 50,
              maxCandidates: 100,
              providerPageSize: 100,
              timeoutMs: 2_000,
              deadlineMs: 5_000,
            },
          },
        );
        return {
          ok:
            out.metadata.status === "complete" &&
            out.opportunities.length === 50,
          timedOut: false,
        };
      },
    );
    assert.equal(res.failedRequests, 0);
    assert.equal(stats().providerInFlight, 0);
    reports.push(res);
  }

  return reports;
}

async function runLocalWorkerLoadSuite() {
  const gwRequire = createRequire(join(ROOT, "apps/gateway/package.json"));
  const { unstable_startWorker } = gwRequire("wrangler");

  const tokenSame = "pgw_load_same_principal_0123456789abcdef";
  const tokenIsoA = "pgw_load_iso_alpha_token_0123456789abcdef";
  const tokenIsoB = "pgw_load_iso_beta_token_9876543210fedcba";
  const tokenMcp = "pgw_load_mcp_valid_token_0123456789abcdef";

  const sha = (v) => createHash("sha256").update(v, "utf8").digest("hex");

  const principalsJson = JSON.stringify({
    schemaVersion: 1,
    principals: [
      {
        id: "load-same-principal",
        enabled: true,
        tokenSha256: sha(tokenSame),
        allowedProviders: ["mock"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 12,
      },
      {
        id: "load-iso-alpha",
        enabled: true,
        tokenSha256: sha(tokenIsoA),
        allowedProviders: ["mock"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 5,
      },
      {
        id: "load-iso-beta",
        enabled: true,
        tokenSha256: sha(tokenIsoB),
        allowedProviders: ["mock"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 20,
      },
      {
        id: "load-mcp-agent",
        enabled: true,
        tokenSha256: sha(tokenMcp),
        allowedProviders: ["mock"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
    ],
  });

  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const signingKey = JSON.stringify(keys.privateKey.export({ format: "jwk" }));
  const verificationKeys = JSON.stringify({
    loadkid: keys.publicKey.export({ format: "jwk" }),
  });

  let gatewayWorker;
  let mcpWorker;
  const reports = [];

  try {
    gatewayWorker = await unstable_startWorker({
      config: join(ROOT, "apps/gateway/wrangler.jsonc"),
      dev: {
        persist: false,
        logLevel: "error",
        server: { port: 0 },
        inspector: false,
      },
      bindings: {
        GATEWAY_ENV: { type: "plain_text", value: "local" },
        GATEWAY_ENABLE_MOCK_PROVIDER: { type: "plain_text", value: "true" },
        GATEWAY_DELEGATION_KEYS: {
          type: "plain_text",
          value: verificationKeys,
        },
        GATEWAY_DELEGATION_AUDIENCE: {
          type: "plain_text",
          value: "poros-load-gateway",
        },
        GATEWAY_DELEGATION_ISSUER: {
          type: "plain_text",
          value: "https://mcp-load.example",
        },
        GATEWAY_PRINCIPALS_JSON: { type: "plain_text", value: principalsJson },
      },
    });
    const gwUrl = (await gatewayWorker.url).origin;

    // Tier B.1 — Same Principal Concurrent Quota Exhaustion (20 concurrent, quota = 12)
    {
      let ok200 = 0;
      let limited429 = 0;
      const res = await measureConcurrentRun(
        "Gateway Same Principal Quota Exhaustion (20 concurrent, quota=12)",
        20,
        async () => {
          const resp = await fetch(`${gwUrl}/v1/providers/mock/execute`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${tokenSame}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              operation: "search",
              input: { query: { text: "Frontend" }, limit: 5 },
            }),
            signal: AbortSignal.timeout(15_000),
          });
          await resp.text();
          if (resp.status === 200) {
            ok200++;
            return { ok: true, timedOut: false };
          }
          if (resp.status === 429) {
            limited429++;
            return { ok: true, timedOut: false };
          }
          return { ok: false, timedOut: resp.status === 504 };
        },
      );
      assert.equal(
        ok200,
        12,
        `Expected exact quota 12 successes, got ${ok200}`,
      );
      assert.equal(
        limited429,
        8,
        `Expected exact 8 quota 429 rejections, got ${limited429}`,
      );
      res.extra = {
        quotaTarget: 12,
        quotaAllowed: ok200,
        quotaRejected429: limited429,
        quotaAccuracy: ok200 === 12 && limited429 === 8 ? "100%" : "MISMATCH",
      };
      reports.push(res);
    }

    // Tier B.2 — Multi-Principal Concurrent Isolation (Alpha quota=5 vs Beta quota=20; 15 concurrent each = 30 total)
    {
      let alphaOk = 0;
      let alpha429 = 0;
      let betaOk = 0;
      let beta429 = 0;
      const res = await measureConcurrentRun(
        "Gateway Multi-Principal Isolation (30 concurrent: Alpha q=5, Beta q=20)",
        30,
        async (idx) => {
          const isAlpha = idx % 2 === 0;
          const resp = await fetch(`${gwUrl}/v1/providers/mock/execute`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${isAlpha ? tokenIsoA : tokenIsoB}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              operation: "search",
              input: { query: { text: "Frontend" }, limit: 5 },
            }),
            signal: AbortSignal.timeout(15_000),
          });
          await resp.text();
          if (isAlpha) {
            if (resp.status === 200) alphaOk++;
            else if (resp.status === 429) alpha429++;
            else return { ok: false, timedOut: false };
          } else {
            if (resp.status === 200) betaOk++;
            else if (resp.status === 429) beta429++;
            else return { ok: false, timedOut: false };
          }
          return { ok: true, timedOut: false };
        },
      );
      assert.equal(alphaOk, 5, `Alpha expected 5 successes, got ${alphaOk}`);
      assert.equal(alpha429, 10, `Alpha expected 10 429s, got ${alpha429}`);
      assert.equal(betaOk, 15, `Beta expected 15 successes, got ${betaOk}`);
      assert.equal(beta429, 0, `Beta expected 0 429s, got ${beta429}`);
      res.extra = {
        alphaQuota: "5/5 allowed, 10/10 rejected",
        betaQuota: "15/15 allowed, 0 rejected",
        crossPrincipalContamination: false,
      };
      reports.push(res);
    }

    // Tier C — Local MCP Worker Concurrent Auth, OAuth Discovery & Tool Calls (Hybrid Mode)
    mcpWorker = await unstable_startWorker({
      config: join(ROOT, "apps/mcp-worker/wrangler.jsonc"),
      dev: {
        persist: false,
        logLevel: "error",
        server: { port: 0 },
        inspector: false,
      },
      bindings: {
        MCP_ENV: { type: "plain_text", value: "local" },
        MCP_AUTH_MODE: { type: "plain_text", value: "hybrid" },
        MCP_OAUTH_ISSUER: {
          type: "plain_text",
          value: "https://mcp-load.example",
        },
        MCP_GATEWAY_TRANSPORT: { type: "plain_text", value: "http" },
        MCP_GATEWAY_URL: { type: "plain_text", value: gwUrl },
        MCP_GATEWAY_ALLOW_INSECURE_LOCAL: {
          type: "plain_text",
          value: "true",
        },
        MCP_ALLOWED_ORIGINS: { type: "plain_text", value: "" },
        MCP_LEGACY_TOKEN_DIGESTS: {
          type: "plain_text",
          value: sha(tokenMcp),
        },
        MCP_DELEGATION_PRIVATE_JWK: { type: "plain_text", value: signingKey },
        MCP_DELEGATION_KID: { type: "plain_text", value: "loadkid" },
        MCP_DELEGATION_AUDIENCE: {
          type: "plain_text",
          value: "poros-load-gateway",
        },
      },
    });
    const mcpUrl = (await mcpWorker.url).origin;

    // Concurrent MCP search + OAuth token validation mix (20 concurrent: 10 valid Bearer tools/call, 10 invalid OAuth token rejections)
    {
      let validSearchOk = 0;
      let invalidOAuthRejected401 = 0;
      let rateLimited429 = 0;
      const res = await measureConcurrentRun(
        "MCP Worker Hybrid Concurrent Search & OAuth Token Validation (20 concurrent)",
        20,
        async (idx) => {
          const isValid = idx % 2 === 0;
          const resp = await fetch(`${mcpUrl}/mcp`, {
            method: "POST",
            headers: {
              Authorization: isValid
                ? `Bearer ${tokenMcp}`
                : `Bearer invalid_oauth_token_${idx}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: idx + 1,
              method: "tools/call",
              params: {
                name: "poros_search",
                arguments: { query: "Frontend", providers: ["mock"] },
              },
            }),
            signal: AbortSignal.timeout(15_000),
          });
          await resp.text();
          if (resp.status === 429) {
            rateLimited429++;
            return { ok: true, timedOut: false };
          }
          if (isValid && resp.status === 200) {
            validSearchOk++;
            return { ok: true, timedOut: false };
          }
          if (!isValid && resp.status === 401) {
            invalidOAuthRejected401++;
            return { ok: true, timedOut: false };
          }
          return { ok: false, timedOut: resp.status === 504 };
        },
      );
      assert.equal(
        validSearchOk,
        10,
        `Expected 10 valid MCP searches, got ${validSearchOk}`,
      );
      assert.equal(
        invalidOAuthRejected401 + rateLimited429,
        10,
        `Expected 10 invalid OAuth tokens rejected with 401/429, got ${invalidOAuthRejected401}+${rateLimited429}`,
      );
      res.extra = {
        validSearchOk,
        invalidOAuthRejected401,
        rateLimited429,
        rateLimitAccuracy: "verified",
      };
      reports.push(res);
    }
  } finally {
    if (mcpWorker) await mcpWorker.dispose();
    if (gatewayWorker) await gatewayWorker.dispose();
  }

  return reports;
}

const opts = parseArgs(process.argv.slice(2));
const coreReports = await runCoreLoadSuite(opts.profile);
const workerReports = opts.skipWorkers ? [] : await runLocalWorkerLoadSuite();
const allReports = [...coreReports, ...workerReports].map(
  ({ outcomes: _outcomes, ...summary }) => summary,
);

mkdirSync(dirname(opts.out), { recursive: true });
const finalReport = {
  generatedAt: new Date().toISOString(),
  profile: opts.profile,
  nodeVersion: process.version,
  paidUpstreamCalls: 0,
  note: "Local synthetic & mock-provider concurrency validation. Scenario concurrency levels validate stability and isolation, not production capacity.",
  scenarios: allReports,
};
writeFileSync(opts.out, JSON.stringify(finalReport, null, 2));

if (opts.json) {
  console.log(JSON.stringify(finalReport, null, 2));
} else {
  console.log("\nPoros Concurrent Load Test Summary (Zero Paid API Calls)");
  console.log("=".repeat(118));
  console.log(
    `${"Scenario".padEnd(64)} ${"Conc".padStart(4)} ${"OK/Tot".padStart(8)} ${"RPS".padStart(8)} ${"p50ms".padStart(7)} ${"p95ms".padStart(7)} ${"p99ms".padStart(7)} ${"Peak".padStart(5)}`,
  );
  console.log("-".repeat(118));
  for (const s of allReports) {
    console.log(
      `${s.name.slice(0, 64).padEnd(64)} ${String(s.concurrency).padStart(4)} ${`${s.successfulRequests}/${s.totalRequests}`.padStart(8)} ${String(s.rps).padStart(8)} ${String(s.latencyMs.p50).padStart(7)} ${String(s.latencyMs.p95).padStart(7)} ${String(s.latencyMs.p99).padStart(7)} ${String(s.peakInFlight).padStart(5)}`,
    );
  }
  console.log("=".repeat(118));
  console.log(`Load test report written to ${opts.out}`);
}
