import assert from "node:assert/strict";
import test from "node:test";
import * as agentRuntime from "../dist/index.js";
import { AgentRuntimeError, createAgentRuntime } from "../dist/index.js";

const EXPECTED_PUBLIC_EXPORTS = [
  "AGENT_SCHEMA_VERSION",
  "AgentRuntime",
  "AgentRuntimeError",
  "BLOCKED_PROVIDERS",
  "DEFAULT_AGENT_HOST_BOUNDS",
  "POROS_VERSION",
  "RECOMMENDED_RESPONSE_BYTE_BUDGETS",
  "abortReasonOf",
  "agentCapabilitiesInputSchema",
  "agentCapabilitiesResultSchema",
  "agentExecutionOverridesSchema",
  "agentSearchInputSchema",
  "assembleSearchRuntime",
  "collectExecutionDiagnostics",
  "collectRuntimeSecrets",
  "compactGeoEligibilitySchema",
  "compactJobOpportunitySchema",
  "compactJobSourceSchema",
  "compactRankedOpportunitySchema",
  "compactSalarySchema",
  "computeOpportunityId",
  "createAgentRuntime",
  "createPlannerAdapter",
  "createRequestLifecycle",
  "executeAssembledSearch",
  "executionModeSchema",
  "executionStopReasonSchema",
  "expansionMetadataSchema",
  "findBlockedProvider",
  "findForbiddenOptionKey",
  "findForbiddenTopLevelKeys",
  "fitSearchResultToByteLimit",
  "formatProviderPlanSummary",
  "formatSearchErrorTarget",
  "isAbortError",
  "isCompactRankedOpportunity",
  "isTimeoutError",
  "listProvidersInputSchema",
  "listProvidersResultSchema",
  "listProvidersSummarySchema",
  "projectSearchResult",
  "projectedSearchResultSchema",
  "providerAvailabilityStatusSchema",
  "providerExecutionSchema",
  "providerPlanValidationSchema",
  "providerReasonCodeSchema",
  "providerStatusEntrySchema",
  "providerTimeoutCeilingFor",
  "raceWithSignal",
  "rankedOpportunitySchema",
  "resolveExecutionConfig",
  "resolveHostBounds",
  "responseLimitSchema",
  "responseOptionsSchema",
  "responseProjectionSchema",
  "resultLimitSchema",
  "safeProviderOptionsSchema",
  "scopeExecutionSchema",
  "searchResultSchema",
  "utf8ByteLength",
  "validateHostedProviderOptionCeilings",
  "validatePolicyAgainstBounds",
  "validateRequestInputSchema",
  "validateRequestResultSchema",
  "validationIssueSchema",
  "verificationMetadataSchema",
  "verificationOptionsSchema",
];

function makeGatewayCaps(overrides = {}) {
  return {
    apiVersion: "v1",
    contractVersion: "1.2.0",
    principalId: "char-principal",
    allowedProfiles: ["quick", "standard", "deep"],
    providers: [
      {
        id: "mock",
        category: "fixture",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: true,
        requiresConfig: false,
        fixture: true,
        quotaUnits: { search: 1 },
      },
      {
        id: "exa",
        category: "web-search",
        operations: ["search"],
        capabilities: { pagination: false, filters: [] },
        available: true,
        requiresConfig: false,
        fixture: false,
        quotaUnits: { search: 1 },
      },
    ],
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 10_000,
    },
    ...overrides,
  };
}

test("characterization: @workspace/agent-runtime public export surface stays unchanged", () => {
  assert.deepEqual(Object.keys(agentRuntime).sort(), EXPECTED_PUBLIC_EXPORTS);
});

test("characterization: fixture mode capabilities, listProviders, validateRequest, and search", async () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "fixture" },
    availableExecutionModes: ["fixture"],
  });

  const caps = runtime.getCapabilities();
  assert.equal(caps.executionMode, "fixture");
  assert.deepEqual(
    caps.profiles.map((p) => p.name),
    ["quick", "standard", "deep"],
  );
  assert.equal(caps.optionalFeatures.fixtureMode, true);
  assert.equal(caps.authentication.required, false);

  const listed = await runtime.listProviders({ includeUnsupported: false });
  assert.equal(listed.executionMode, "fixture");
  assert.equal(listed.providers.some((p) => p.id === "hiringcafe"), false);
  assert.deepEqual(listed.summary.selectableSearchProviders, ["mock"]);

  const validation = await runtime.validateRequest({
    query: "Frontend",
    providers: ["mock"],
    providerOptions: { exa: { searchType: "lite" } },
  });
  assert.equal(validation.valid, true);
  assert.equal(validation.validationScope.local, true);
  assert.equal(validation.validationScope.gateway, false);
  assert.ok(
    validation.issues.some(
      (i) => i.severity === "warning" && i.code === "unused-provider-options",
    ),
  );

  const result = await runtime.search({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.metadata.projection, "compact");
  assert.equal(result.opportunities.length, 2);
});

test("characterization: direct mode handles missing credentials, blocked providers, and unused options", async () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
  });

  const listed = await runtime.listProviders({ includeUnsupported: true });
  assert.equal(listed.executionMode, "direct");
  assert.equal(
    listed.providers.find((p) => p.id === "greenhouse")?.reasonCode,
    "requires-config",
  );
  assert.equal(
    listed.providers.find((p) => p.id === "exa")?.reasonCode,
    "missing-credentials",
  );
  assert.equal(
    listed.providers.find((p) => p.id === "hiringcafe")?.status,
    "blocked",
  );

  const blocked = await runtime.validateRequest({
    query: "Engineer",
    providers: ["hiringcafe"],
  });
  assert.equal(blocked.valid, false);
  assert.ok(blocked.issues.some((i) => i.code === "blocked-provider"));

  await assert.rejects(
    () => runtime.search({ query: "Engineer", providers: ["hiringcafe"] }),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
});

test("characterization: gateway mode preserves checkGateway=false profile error and explicit partial failures", async () => {
  let capabilitiesCalls = 0;
  let executeCalls = 0;
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.invalid",
        token: "pgw_char_token_0123456789abcdef",
        timeoutMs: 5_000,
        maxResponseBytes: 2_097_152,
      },
    },
    gatewayDeps: {
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/v1/capabilities") {
          capabilitiesCalls++;
          return Response.json(makeGatewayCaps());
        }
        if (pathname === "/v1/providers/exa/execute") {
          executeCalls++;
          return Response.json(
            {
              requestId: "req-exa-fail",
              error: {
                code: "UPSTREAM_UNAVAILABLE",
                message: "Exa down",
                retryable: false,
                source: "upstream",
                provider: "exa",
                usage: { upstreamDispatched: true, requests: 1 },
              },
            },
            { status: 503 },
          );
        }
        if (pathname === "/v1/providers/mock/execute") {
          executeCalls++;
          return Response.json({
            requestId: "req-mock-ok",
            provider: "mock",
            operation: "search",
            data: {
              opportunities: [
                {
                  title: "Frontend Engineer",
                  company: "Acme",
                  excerpt: "React and TypeScript role.",
                  locations: ["Remote"],
                  remoteEligible: true,
                  employmentTypes: ["full-time"],
                  salary: null,
                  requiredSkills: ["TypeScript"],
                  publishedAt: "2026-12-01T00:00:00.000Z",
                  applicationUrl: "https://example.invalid/jobs/1",
                  visaSponsorship: null,
                  timezones: null,
                  seniority: "senior",
                  language: "en",
                  sources: [
                    {
                      provider: "mock",
                      postingId: "1",
                      url: "https://example.invalid/jobs/1",
                      retrievedAt: "2026-12-10T00:00:00.000Z",
                      evidence: [],
                    },
                  ],
                },
              ],
              nextCursor: null,
              errors: [],
              usage: {
                requests: 1,
                retries: 0,
                modelInvocations: 0,
                inputTokens: null,
                outputTokens: null,
                reportedCost: null,
                estimatedCost: null,
              },
            },
            metadata: {
              durationMs: 1,
              upstreamDurationMs: 1,
              timeoutMs: 5_000,
              quotaUnits: 1,
            },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });

  // checkGateway=false without preloaded capabilities rejects profile validation
  const noCapsProfile = await runtime.validateRequest({
    query: "Frontend",
    profile: "quick",
    checkGateway: false,
  });
  assert.equal(noCapsProfile.valid, false);
  assert.equal(noCapsProfile.issues[0]?.code, "invalid_input");
  assert.match(
    noCapsProfile.issues[0]?.message ?? "",
    /Profile authorization requires Gateway capabilities/,
  );
  assert.equal(capabilitiesCalls, 0);

  // Explicit non-profile search executes without calling /v1/capabilities and preserves partial failures
  const partial = await runtime.search({
    query: "Frontend",
    providers: ["exa", "mock"],
    execution: { retries: 0 },
  });
  assert.equal(partial.metadata.status, "partial");
  assert.equal(partial.opportunities.length, 1);
  assert.equal(capabilitiesCalls, 0);
  assert.equal(executeCalls, 2);

  // Preloaded capabilities with checkGateway=false still authorize profile without HTTP
  const preloaded = await runtime.validateRequest(
    {
      query: "Frontend",
      profile: "quick",
      checkGateway: false,
    },
    { gatewayCapabilities: makeGatewayCaps() },
  );
  assert.equal(preloaded.valid, true);
  assert.equal(preloaded.validationScope.gateway, false);
  assert.equal(capabilitiesCalls, 0);
  assert.equal(executeCalls, 2);
});
