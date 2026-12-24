import assert from "node:assert/strict";
import test from "node:test";
import {
  createExaProvider,
  createFirecrawlProvider,
  createGreenhouseProvider,
  createHeadcountLabsProvider,
  createJoboProvider,
  createJobPostingsProvider,
  createJobsPipeProvider,
  createSerpApiProvider,
  createTheirStackProvider,
  environmentCredentialResolver,
} from "../dist/index.js";
import { NOW } from "./characterization-providers-helpers.mjs";

test("all 9 provider adapters expose expected identities and fail gracefully when unconfigured", async () => {
  const deps = {
    fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    now: () => NOW,
    resolveCredential: environmentCredentialResolver({}),
  };
  const ctx = {
    now: NOW,
    signal: AbortSignal.timeout(5000),
    pageSize: 5,
    cursor: null,
  };
  const query = { text: "TypeScript engineer", origin: "user" };
  assert.throws(
    () => createGreenhouseProvider({ boards: [] }, deps),
    TypeError,
  );
  const adapters = [
    ["exa", createExaProvider({}, deps)],
    ["firecrawl", createFirecrawlProvider({}, deps)],
    ["greenhouse", createGreenhouseProvider({ boards: ["acme"] }, deps)],
    ["headcount-labs", createHeadcountLabsProvider({}, deps)],
    ["jobo", createJoboProvider({}, deps)],
    ["jobpostings", createJobPostingsProvider({}, deps)],
    ["jobspipe", createJobsPipeProvider({}, deps)],
    ["serpapi", createSerpApiProvider({}, deps)],
    ["theirstack", createTheirStackProvider({}, deps)],
  ];
  for (const [id, adapter] of adapters) {
    assert.equal(adapter.id, id);
    const result = await adapter.searchPage(query, ctx);
    assert.ok(Array.isArray(result.opportunities));
    assert.ok(Array.isArray(result.errors));
  }
});
