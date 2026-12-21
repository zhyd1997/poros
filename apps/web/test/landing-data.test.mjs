import assert from "node:assert/strict";
import test from "node:test";

import { mcpClients, defaultClientId } from "../modules/landing/data/mcp-clients.ts";
import { providerGroups, providersHeadline } from "../modules/landing/data/providers.ts";

test("mcp clients preserve curated order and default selection", () => {
  const ids = mcpClients.map((client) => client.id);
  assert.deepEqual(ids, [
    "chatgpt",
    "claude",
    "grok-bot",
    "grok-build",
    "muse",
    "gemini",
  ]);
  assert.equal(defaultClientId, "chatgpt");
  assert.equal(mcpClients.length, 6);
});

test("provider groups match approved directory membership", () => {
  assert.equal(providersHeadline, "Multiple providers, one interface.");
  assert.equal(providerGroups.length, 3);

  const web = providerGroups.find((group) => group.id === "web-search");
  assert.deepEqual(
    web?.providers.map((provider) => provider.name),
    ["Firecrawl", "Exa", "SerpApi"],
  );

  const apis = providerGroups.find((group) => group.id === "job-apis");
  assert.deepEqual(
    apis?.providers.map((provider) => provider.name),
    [
      "Headcount Labs",
      "Jobo",
      "JobPostings",
      "JobsPipe",
      "TheirStack",
    ],
  );

  const boards = providerGroups.find((group) => group.id === "job-boards");
  assert.deepEqual(
    boards?.providers.map((provider) => provider.name),
    ["Greenhouse"],
  );
});