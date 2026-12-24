import assert from "node:assert/strict";
import test from "node:test";
import {
  createAgentRuntime,
  executeAssembledSearch,
} from "@workspace/agent-runtime";
import {
  makeExaResponse,
  makeFirecrawlResponse,
} from "./mcp-lifecycle-and-parity-helpers.mjs";

test("multi-provider mocked HTTP parity across Direct executeAssembledSearch and MCP AgentRuntime (Exa & Firecrawl per-scope, dedupe, retries, partial failure, query expansion)", async () => {
  const sharedJobUrl = "https://boards.greenhouse.io/synth/jobs/101";
  const exaCommunityUrl = "https://news.ycombinator.com/item?id=420001";
  const firecrawlOnlyUrl = "https://careers.synth.example/jobs/303";

  let exaAttempts = 0;
  let firecrawlAttempts = 0;

  const createMockFetch = () => {
    let localExaCalls = 0;
    return async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.exa.ai/")) {
        exaAttempts++;
        localExaCalls++;
        const body = JSON.parse(String(init?.body ?? "{}"));
        // Simulate transient 503 on first attempt -> retried by Core
        if (localExaCalls === 1) {
          return new Response("Temporarily unavailable", { status: 503 });
        }
        const isCommunity = (body.includeDomains ?? []).some(
          (d) => d.includes("ycombinator") || d.includes("v2ex"),
        );
        if (isCommunity) {
          return makeExaResponse("community", [
            {
              title: "Hiring Senior TypeScript Engineer (Remote)",
              url: exaCommunityUrl,
              text: "We are hiring a remote full-time Senior TypeScript React engineer. Apply now.",
            },
          ]);
        }
        return makeExaResponse("ats", [
          {
            title: "Staff Frontend Engineer",
            url: sharedJobUrl,
            text: "Full-time remote Staff Frontend Engineer using TypeScript and React.",
          },
        ]);
      }

      if (url.startsWith("https://api.firecrawl.dev/")) {
        firecrawlAttempts++;
        const body = JSON.parse(String(init?.body ?? "{}"));
        const q = String(body.query ?? "");
        if (q.includes("greenhouse.io") || q.includes("lever.co")) {
          return makeFirecrawlResponse([
            {
              title: "Staff Frontend Engineer",
              url: sharedJobUrl,
              text: "Remote full-time Staff Frontend Engineer with TypeScript.",
            },
          ]);
        }
        return makeFirecrawlResponse([
          {
            title: "Frontend Platform Engineer",
            url: firecrawlOnlyUrl,
            text: "Remote full-time Frontend Platform Engineer.",
          },
        ]);
      }

      return new Response("Not found", { status: 404 });
    };
  };

  const env = {
    EXA_API_KEY: "exa_mock_key_0123456789",
    FIRECRAWL_API_KEY: "fc_mock_key_0123456789",
  };
  const providerOptions = {
    exa: { scopeStrategy: "per-scope", scopes: ["ats", "community"] },
    firecrawl: {
      scopeStrategy: "per-scope",
      scopes: ["ats", "career-sites"],
    },
  };
  const searchArgs = {
    query: "Frontend Engineer",
    providers: ["exa", "firecrawl"],
    providerOptions,
    execution: {
      requestBudget: 5,
      totalRequestBudget: 12,
      retries: 1,
      retryJitterRatio: 0,
    },
    llm: { provider: "mock", model: "demo" },
  };
  const fixedClock = {
    now: () => Date.parse("2026-12-06T00:00:00Z"),
    monotonic: () => performance.now(),
    schedule: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  };

  // Run 1: Shared CLI-style executeAssembledSearch
  const directResult = await executeAssembledSearch({
    request: { query: searchArgs.query },
    providers: searchArgs.providers,
    policy: searchArgs.execution,
    llm: searchArgs.llm,
    clock: fixedClock,
    assembly: {
      executionConfig: { mode: "direct" },
      providers: {
        exa: { enabled: true, options: providerOptions.exa },
        firecrawl: { enabled: true, options: providerOptions.firecrawl },
      },
      llm: { provider: "mock", model: "demo", queries: ["React Engineer"] },
      env,
      providerDeps: { fetch: createMockFetch() },
      selectedProviderIds: searchArgs.providers,
    },
  });

  // Run 2: AgentRuntime (MCP path) with equivalent effective inputs
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: env,
    fixtureLlmQueries: { demo: ["React Engineer"] },
    providerDeps: { fetch: createMockFetch() },
    clock: fixedClock,
  });
  const mcpResult = await runtime.search(searchArgs);

  // Exact deterministic parity between CLI shared execution and MCP AgentRuntime
  assert.deepEqual(
    mcpResult.opportunities.map((o) => ({
      url: o.job.applicationUrl,
      score: o.score,
      providers: o.job.sources.map((s) => s.provider).sort(),
    })),
    directResult.opportunities.map((o) => ({
      url: o.job.applicationUrl,
      score: o.score,
      providers: o.job.sources.map((s) => s.provider).sort(),
    })),
  );
  assert.deepEqual(mcpResult.metadata.counts, directResult.metadata.counts);
  assert.equal(mcpResult.metadata.expansion?.status, "expanded");
  assert.equal(mcpResult.metadata.expansion?.additionalQueries, 1);

  // Deduplicated shared URL merged across Exa and Firecrawl
  const merged = mcpResult.opportunities.find(
    (o) => o.job.applicationUrl === sharedJobUrl,
  );
  assert.ok(merged, "Shared URL must be present and deduplicated");
  assert.deepEqual(
    [...new Set(merged.job.sources.map((s) => s.provider))].sort(),
    ["exa", "firecrawl"],
  );
  assert.ok(exaAttempts >= 4 && firecrawlAttempts >= 4);
  assert.ok(mcpResult.metadata.usage.retries >= 1);
});
