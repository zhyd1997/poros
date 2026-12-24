import assert from "node:assert/strict";
import test from "node:test";

test("CLI render and search-command cover tags, plan summaries, gateway provider formatting, and profile selection guards", async () => {
  const { searchText, formatGatewayProviderList } =
    await import("../dist/render.js");
  const { runSearchCommand } = await import("../dist/search-command.js");
  const { InputError } = await import("../dist/config.js");

  const rendered = searchText({
    schemaVersion: 1,
    opportunities: [
      {
        score: 0.91,
        matchStatus: "uncertain",
        uncertainFields: ["location"],
        job: {
          title: "Platform\u0007 Engineer",
          company: "Acme",
          locations: ["Remote"],
          remoteEligible: true,
          geoRestrictions: ["US", "CA"],
          applicationUrl: null,
          sources: [{ provider: "exa", url: "https://example.test/job-1" }],
        },
      },
      {
        score: 0.55,
        matchStatus: "uncertain",
        uncertainFields: [],
        job: {
          title: "Backend Engineer",
          company: null,
          locations: [],
          remoteEligible: false,
          geoRestrictions: [],
          applicationUrl: "https://example.test/apply-2",
          sources: [
            { provider: "exa", url: "https://example.test/job-2" },
            { provider: "exa", url: "https://example.test/job-2b" },
          ],
        },
      },
    ],
    metadata: {
      status: "complete",
      providers: [
        {
          provider: "exa",
          status: "ok",
          plannedScopes: ["ats", "career-sites"],
          scopeStrategy: "per-scope",
        },
        {
          provider: "firecrawl",
          status: "ok",
        },
      ],
    },
  });
  assert.match(rendered, /Platform  Engineer/);
  assert.match(rendered, /remote/);
  assert.match(rendered, /geo: US, CA/);
  assert.match(rendered, /uncertain \(location\)/);
  assert.match(rendered, /uncertain$/m);
  assert.match(rendered, /https:\/\/example\.test\/job-1/);
  assert.match(rendered, /https:\/\/example\.test\/apply-2/);
  assert.doesNotMatch(rendered, /Mock fixture provider selected/);

  const gwList = formatGatewayProviderList(
    {
      principalId: "alpha",
      limits: { maxProviders: 8 },
      providers: [
        {
          id: "mock",
          category: "fixture",
          available: true,
          requiresConfig: false,
          fixture: true,
          operations: ["search"],
          capabilities: { pagination: true, filters: ["remote"] },
          quotaUnits: 0,
        },
        {
          id: "exa",
          category: "web-search",
          available: false,
          unavailableReason: "disabled",
          requiresConfig: false,
          fixture: false,
          operations: ["search"],
          quotaUnits: 1,
        },
        {
          id: "openai-compatible",
          category: "llm",
          available: true,
          requiresConfig: false,
          fixture: false,
          operations: ["expand"],
          allowedModels: ["gpt-4o-mini"],
          capabilities: { pagination: false, filters: [] },
          quotaUnits: 1,
        },
      ],
    },
    { providers: { mock: { enabled: true } } },
  );
  assert.equal(gwList.data.providers[0].enabled, true);
  assert.equal(gwList.data.providers[1].unavailableReason, "disabled");
  assert.deepEqual(gwList.data.providers[1].capabilities, {
    pagination: false,
    filters: [],
  });
  assert.deepEqual(gwList.data.providers[2].allowedModels, ["gpt-4o-mini"]);
  assert.match(gwList.text, /mock \(fixture\)/);
  assert.match(gwList.text, /unavailable/);
  assert.match(gwList.text, /models gpt-4o-mini/);
  assert.match(gwList.text, /pagination yes/);
  assert.match(gwList.text, /filters remote/);
  assert.match(gwList.text, /filters none/);

  const baseCatalog = [
    { id: "mock", enabled: true, ready: true, credentials: "not-needed" },
    { id: "exa", enabled: true, ready: true, credentials: "missing" },
  ];
  const makeSearchParams = (overrides) => ({
    values: { format: "json" },
    query: "Frontend",
    config: { profile: "quick" },
    assembled: { catalog: baseCatalog },
    executionConfig: { mode: "direct" },
    json: true,
    signal: new AbortController().signal,
    emit: () => {},
    ...overrides,
  });

  await assert.rejects(
    () =>
      runSearchCommand(
        makeSearchParams({ values: { providers: "mock,exa", format: "json" } }),
      ),
    (err) =>
      err instanceof InputError &&
      err.message === "Invalid profile provider selection.",
  );

  await assert.rejects(
    () =>
      runSearchCommand(
        makeSearchParams({
          executionConfig: { mode: "gateway" },
          assembled: {
            catalog: baseCatalog,
            gatewayClient: {
              capabilities: async () => ({
                allowedProfiles: [],
                providers: [],
              }),
            },
          },
        }),
      ),
    (err) =>
      err instanceof InputError &&
      err.message === "Profile unavailable for Gateway principal.",
  );

  await assert.rejects(
    () =>
      runSearchCommand(
        makeSearchParams({
          values: { providers: "exa", format: "json" },
          executionConfig: { mode: "gateway" },
          assembled: {
            catalog: baseCatalog,
            gatewayClient: {
              capabilities: async () => ({
                allowedProfiles: ["quick"],
                providers: [
                  { id: "mock", available: true, operations: ["search"] },
                  { id: "exa", available: false, operations: ["search"] },
                ],
              }),
            },
          },
        }),
      ),
    (err) =>
      err instanceof InputError &&
      err.message === "Unauthorized profile provider.",
  );

  await assert.rejects(
    () =>
      runSearchCommand(
        makeSearchParams({
          executionConfig: { mode: "gateway" },
          assembled: {
            catalog: baseCatalog,
            gatewayClient: {
              capabilities: async () => ({
                allowedProfiles: ["quick"],
                providers: [
                  { id: "mock", available: false, operations: ["search"] },
                ],
              }),
            },
          },
        }),
      ),
    (err) =>
      err instanceof InputError &&
      err.message === "Invalid profile provider selection.",
  );
});
