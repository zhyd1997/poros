import test from "node:test";
import assert from "node:assert/strict";
import {
  createExaProvider,
  createFirecrawlProvider,
  SCOPE_DOMAINS,
} from "@workspace/providers";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { now } from "./integrations-helpers.mjs";

test("Exa and Firecrawl deduplicate equivalent execution units, enforce custom domain precedence, and fail fast without credentials", async () => {
  // 1. Custom + web with explicit includeDomains collapse to 1 deduplicated unit (never bypassing includeDomains).
  const exaDup = createExaProvider({
    scopeStrategy: "per-scope",
    scopes: ["web", "custom"],
    includeDomains: ["careers.acme.com"],
  });
  const exaPlan = exaDup.planExecution({
    queries: [{ text: "Frontend Engineer", filters: {} }],
    maxUnits: 50,
  });
  assert.equal(exaPlan.strategy, "per-scope");
  assert.deepEqual(exaPlan.groups, ["web", "custom"]);
  assert.equal(exaPlan.units.length, 1);

  const fcDup = createFirecrawlProvider({
    scopeStrategy: "per-scope",
    scopes: ["ats", "job-boards"],
    includeDomains: ["careers.acme.com"],
  });
  const fcPlan = fcDup.planExecution({
    queries: [{ text: "Frontend Engineer", filters: {} }],
    maxUnits: 50,
  });
  assert.equal(fcPlan.units.length, 1);

  // 2. Excluding all curated domains of the sole selected scope throws in per-scope mode.
  assert.throws(
    () =>
      createExaProvider({
        scopeStrategy: "per-scope",
        scopes: ["community"],
        excludeDomains: [...SCOPE_DOMAINS.community],
      }),
    /excluded/,
  );

  // 3. Invalid scopeStrategy rejects fast.
  assert.throws(
    () => createExaProvider({ scopeStrategy: "adaptive" }),
    /Invalid Exa/,
  );
  assert.throws(
    () => createFirecrawlProvider({ scopeStrategy: "adaptive" }),
    /Invalid Firecrawl/,
  );

  // 4. Missing credentials short-circuit before HTTP and skip remaining scopes (0 HTTP calls).
  let httpCalls = 0;
  const registry = new ProviderRegistry();
  registry.register(
    createExaProvider(
      {
        scopeStrategy: "per-scope",
        scopes: ["ats", "career-sites", "community", "open-source"],
      },
      {
        now,
        resolveCredential: () => undefined,
        fetch: async () => {
          httpCalls++;
          throw new Error("should not call fetch");
        },
      },
    ),
  );
  const unauthRes = await new SearchEngine(registry).search(
    { query: "Frontend Engineer" },
    { providers: ["exa"], policy: { requestBudget: 4 } },
  );
  assert.equal(httpCalls, 0);
  assert.equal(unauthRes.metadata.status, "failed");
  assert.equal(unauthRes.metadata.usage.requests, 0);
  assert.equal(unauthRes.metadata.providers[0].stopReason, "unauthorized");
  assert.deepEqual(
    unauthRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.stopReason,
    ]),
    [
      ["ats", "failed", "unauthorized"],
      ["career-sites", "skipped", "unauthorized"],
      ["community", "skipped", "unauthorized"],
      ["open-source", "skipped", "unauthorized"],
    ],
  );
});
