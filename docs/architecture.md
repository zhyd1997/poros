# Architecture

This page describes the system implemented in the current tree and the search-engine behavior inside `@workspace/core`. Items that are not implemented are listed at the end of the system section.

## System architecture (implemented)

Three views stay distinct:

- **Runtime invocation**: which host process runs search, and which execution path that host takes.
- **Package dependencies**: which workspace packages import which others. Shared libraries are bundled into the invoking host.
- **Deployment boundaries**: which Cloudflare Workers, bindings, and secret stores exist when remote MCP or the Gateway is hosted.

`@workspace/core` and `@workspace/agent-runtime` are libraries. They are not network services.

### Runtime invocation

```mermaid
flowchart TD
    CLI["CLI host"]
    LOCAL["Local MCP host"]
    REMOTE["Remote MCP Worker host"]
    LOCAL --> MCP["Shared MCP Server"]
    REMOTE --> MCP
    CLI --> RUNTIME["Shared Agent Runtime primitives"]
    MCP --> RUNTIME
    RUNTIME --> CORE["Core Search Engine"]
    CORE -->|"Direct"| LOCAL_ADAPTERS["Host-registered local adapters"]
    CORE -->|"Gateway"| EXEC_PROVIDER["Executor-backed SearchProvider"]
    CORE -->|"Fixture"| MOCK["Mock Provider"]
    EXEC_PROVIDER --> GW_EXECUTOR["Gateway Provider Executor"]
    GW_EXECUTOR --> CLIENT["Gateway Client"]
    CLIENT --> GW["Trusted Provider Gateway"]
    GW --> HOSTED_ADAPTERS["Gateway-registered adapters"]
    LOCAL_ADAPTERS --> API["Upstream Provider APIs"]
    HOSTED_ADAPTERS --> API
```

These arrows are runtime invocation inside the host. They are not static package-dependency edges. Core depends on the `SearchProvider` and `ProviderExecutor` contracts in `@workspace/core`. It does not import `@workspace/gateway-client` or `@workspace/providers`.

The CLI uses `assembleSearchRuntime` and `executeAssembledSearch` from `@workspace/agent-runtime`. It does not instantiate the `AgentRuntime` class and does not inherit hosted MCP response-byte fitting. Local stdio MCP and the remote MCP Worker construct `AgentRuntime`, then register tools through `@workspace/mcp-server`.

Core receives a `ProviderRegistry` of `SearchProvider` implementations. Direct mode registers local adapters. Gateway mode registers executor-backed Providers from `@workspace/gateway-client`; each of those Providers calls a Gateway Provider Executor, which uses Gateway Client to reach the Trusted Provider Gateway. Fixture mode registers only the Mock Provider. Local and hosted adapters are separate process instances of the same reusable package.

Remote MCP constructs its runtime in Gateway mode only. The CLI disables fixture mode. Gateway mode never falls back to local Provider credentials.

### Deployment boundaries

```mermaid
flowchart TD
    CLI["CLI process"]
    STDIO["stdio MCP process"]
    MCPW["MCP Worker"]
    GW["Gateway Worker"]
    QUOTA["QuotaCoordinator Durable Object"]
    SECRETS["Secrets Store"]
    OAUTH["OAUTH_KV and OAuthState, OAuth or hybrid only"]
    CLI -->|"Gateway mode HTTPS"| GW
    STDIO -->|"Gateway mode HTTPS"| GW
    MCPW -->|"Service Binding or HTTPS"| GW
    MCPW -.-> OAUTH
    GW --> QUOTA
    GW --> SECRETS
```

Direct and fixture searches stay inside the local CLI or stdio process. The Gateway authenticates protected API requests, including those sent through Cloudflare Service Bindings. `/health` remains publicly accessible. Service Bindings do not bypass authentication, authorization, rate limiting, or applicable execution quotas. The MCP Worker holds no upstream Provider API keys and does not load `GATEWAY_PRINCIPALS_JSON`. OAuth access tokens stay on the MCP Worker; Gateway calls then use short-lived signed delegation.

| Piece | Role in the current tree |
| --- | --- |
| CLI (`apps/cli`) | Direct mode with local provider keys, or Gateway mode with `POROS_GATEWAY_URL` and `POROS_GATEWAY_TOKEN`. Uses shared assembly and `executeAssembledSearch`. Fixture mode is disabled. No remote OAuth dance |
| stdio MCP (`apps/mcp-local`) | Same tools as the remote Worker. Defaults to Gateway mode. `fixture` and `direct` are explicit |
| MCP server (`@workspace/mcp-server`) | Transport-independent tool registration, MCP response packaging, and wire-envelope measurement, reused by local stdio and the remote Worker |
| MCP server tools | `poros_search`, `poros_list_providers`, `poros_validate_request`, `poros_get_capabilities` |
| Agent runtime (`@workspace/agent-runtime`) | Shared execution configuration, runtime assembly, agent-facing validation, host bounds, response projection, and response-size fitting |
| MCP Worker (`apps/mcp-worker`) | Public Streamable HTTP front door. Bearer, OAuth, or hybrid. Runs Core orchestration in the Worker. Signs Gateway calls in OAuth mode |
| Gateway Worker (`apps/gateway`) | Principal policy, rate limits, daily quota, Secrets Store, and bounded single-provider execution. Does not run multi-provider search orchestration |
| Core (`@workspace/core`) | Domain contracts, scheduling, retries, deadlines, cancellation, deduplication, filtering, ranking, and usage accounting |
| Provider adapters (`@workspace/providers`) | Ten offline-verified adapters. HiringCafe is not implemented |
| LLM (`@workspace/llm`) | Optional expansion. Off unless a host selects it. Gateway expansion also requires Gateway policy |
| Logger (`@workspace/logger`) | Structured logging primitives reused by Gateway and MCP Worker observability modules. Not a search-pipeline stage |
| Normalization | Adapters emit one opportunity shape. Core deduplicates by canonical URL or employer-scoped requisition ID and merges evidence |
| Authentication | Gateway SHA-256 Bearer digests. MCP OAuth access tokens stay on the MCP Worker. Delegation is ECDSA P-256 |
| Secrets | Upstream keys in Direct env or Gateway Secrets Store. Principal JSON and the private signing JWK are Worker secrets |
| Cloudflare | Gateway and MCP Workers, Secrets Store, Service Bindings, rate-limit bindings, and Gateway `QuotaCoordinator`. MCP `OAUTH_KV` and `OAuthState` are required only for `oauth` or `hybrid` |
| Website (`apps/web`) | Poros website and landing page. Not on the job-search execution path |
| Database (`packages/db`) | Database infrastructure supporting the web workspace |
| UI (`packages/ui`) | Shared UI components for the website |
| TypeScript config (`packages/typescript-config`) | Shared compiler configuration used across the monorepo at build time |

### Request lifecycle

1. A remote client calls `POST /mcp`. Browser clients may send `Origin`. Missing `Origin` is allowed.
2. The MCP Worker authenticates the caller. Bearer mode forwards the principal token. OAuth mode checks the access token, then signs a delegation.
3. The Gateway loads `GATEWAY_PRINCIPALS_JSON`, checks the digest or the delegation, and returns capabilities.
4. Tool calls stay inside hosted bounds. Search orchestration runs in Core inside the MCP Worker. Each Gateway-backed Provider call is executed by the Gateway. The Gateway resolves the required Provider credentials, if any, before dispatching each authorized execution request. Providers may need no credentials, one API key, or a multi-secret mapping; unsupported authentication mechanisms fail closed.
5. Optional Exa discovery or enrichment runs only when those provider options are enabled. Follow-ups consume remaining request budget.
6. Core deduplicates, filters, and ranks. `@workspace/agent-runtime` projects the result and fits it to the hosted response budget. `@workspace/mcp-server` packages the MCP tool result. The MCP Worker returns one JSON-RPC body.

Local CLI and stdio skip the MCP Worker. Direct mode also skips the Gateway and uses process environment keys. Gateway mode from the CLI talks to the Gateway HTTPS API and does not use MCP OAuth.

### Trust boundaries

- Untrusted: job text, client-supplied search JSON, OAuth client metadata, and redirect URIs until they pass the registration checks.
- MCP Worker trust: it sees OAuth tokens and the private delegation key. It does not see upstream API keys or the principal document.
- Gateway trust: it sees principal tokens or delegations, the public key ring, and upstream secrets. It does not trust MCP client redirect URIs.
- Operators: Wrangler secrets, KV, and Durable Object storage.

A Service Binding does not move a caller across that boundary. Contract `1.2.0` is required for delegation. Bearer clients can still talk to an older additive Gateway.

Profiles `quick`, `standard`, and `deep` are implemented. `allowedProfiles` is part of principal policy. The single OAuth Durable Object and the 30-second delegation replay window are accepted limits, not future work.

### Not implemented

Client ID Metadata Documents, OIDC, a separate authorization Worker, public plugin distribution, automated production deploy, upstream-provider OAuth refresh, a search history database, and a product search dashboard. `apps/web` is the Poros website and landing page. `packages/db` supports that website. `packages/ui` provides shared UI components. The website and database are not required for standalone search execution. `packages/typescript-config` is shared compiler configuration used by CLI, MCP, Gateway, Core, Agent Runtime, and other workspaces during development and compilation. It is a build-time dependency, not a runtime service.

[OAuth flows](oauth.md) · [Gateway architecture](gateway/architecture.md) · [Configuration](configuration.md) · [Security](security.md)

# Search architecture


`@workspace/core` owns request/result schemas, provider scheduling, cross-provider deduplication, filtering, explainable ranking, and usage accounting. The host registers search adapters from `@workspace/providers` (or custom implementations of `SearchProvider`) and optional query expanders from `@workspace/llm`. The engine runs standalone without a database, web server, or mandatory LLM.

## Package boundaries

```text
apps/cli         → @workspace/agent-runtime, @workspace/core, @workspace/providers, @workspace/llm, @workspace/gateway-client, @workspace/gateway-contracts
apps/mcp-local   → @workspace/mcp-server, @workspace/agent-runtime, @workspace/gateway-contracts, @modelcontextprotocol/server
apps/mcp-worker  → @workspace/mcp-server, @workspace/agent-runtime, @workspace/gateway-client, @workspace/gateway-contracts, @workspace/logger, @modelcontextprotocol/server, @cloudflare/workers-oauth-provider, hono
@workspace/mcp-server → @workspace/agent-runtime, @workspace/core, @workspace/gateway-contracts, @modelcontextprotocol/server
@workspace/agent-runtime → @workspace/core, @workspace/providers, @workspace/llm, @workspace/gateway-client, @workspace/gateway-contracts
apps/gateway     → @workspace/core, @workspace/providers, @workspace/llm, @workspace/gateway-contracts, @workspace/logger
@workspace/logger → no workspace package dependencies
```

Core stays independent of specific provider IDs, HTTP transports, credentials, model vendors, the CLI, MCP transports, the Gateway runtime, and the web/database workspaces. `@workspace/agent-runtime` stays runtime-agnostic (zero Node.js APIs or MCP SDK imports) and shares execution configuration, host bounds, validation, provider assembly, response projection, and response-size fitting across CLI, stdio MCP, and remote Streamable HTTP MCP. The CLI uses those assembly and execution primitives without hosted MCP clamping. `ProviderExecutor` (`createDirectProviderExecutor` / `createExecutorBackedProvider`) separates direct and Gateway execution cleanly without duplicating provider adapters. `builtInProviders` in `@workspace/providers` supplies declarative provider metadata and factories so hosts discover and validate adapters without hardcoded branching. `@workspace/logger` is imported by Gateway and MCP Worker observability modules only. See [Gateway Architecture](gateway/architecture.md) and [External Agent Integrations](agents/README.md).

### Core internal modules (`packages/core/src/`, `v0.5.0+`)

Since `v0.5.0`, the core orchestration engine and result processing pipeline are decomposed into focused, acyclic modules while preserving backward-compatible re-export barrels (`engine.ts`, `processing.ts`, and `index.ts`):

```text
packages/core/src/
├── engine/         # search-engine.ts (orchestrator), search-context.ts, search-clock.ts
├── scheduler/      # concurrency-limiter.ts, retry-policy.ts, page-attempt.ts,
│                   # provider-collector.ts, planned-scopes.ts, execution-summary.ts, planned-collector.ts
├── verification/   # types.ts, publication.ts (bounded public-page publication verifier)
├── expansion/      # query-expansion.ts (optional bounded LLM query expansion)
└── processing/     # canonical-url.ts, identity.ts, compatibility.ts, evidence.ts,
                    # field-reconcilers.ts, reconciliation.ts, deduplication.ts,
                    # filtering.ts, ranking-criteria.ts, ranking.ts, pipeline.ts, shared.ts
```

Quality engineering gates (coverage, static complexity, property-based testing, security scanning, and concurrent load testing) are documented under [`docs/quality/overview.md`](quality/overview.md).

## Request, opportunity, and result schemas

- **Search request** (`searchRequestSchema`):
  - `query`: required non-empty search text.
  - `filters`: optional `locations`, `geoRestrictions`, `employmentTypes` (`full-time`, `part-time`, `contract`, `internship`, `temporary`, `freelance`, `contract-to-hire`, `paid-open-source`), `remote`, `visaSponsorship`, `language`, `includeKeywords`, `excludeKeywords`, `publishedFrom`, `publishedUntil`, and `unknownPolicy` (`"strict"` default, `"confirmed-only"`, or `"include"`).
  - `preferences`: optional `mode` (`"augment"` default or `"replace"`), `skills`, `employmentTypes`, `locations`, `geoRestrictions`, `remote`, `visaSponsorship`, `timezones`, `workingHourOverlap`, `seniority`, `preferRecent`, `preferQueryRelevance`, `preferTitleRelevance`, `preferEvidenceQuality`, `preferSourceReliability`, `preferEligibilityCertainty`, and `weights` (positive finite weights per criterion, including `titleRelevance` and `eligibilityCertainty`).
- **Job opportunity** (`jobOpportunitySchema`):
  - Captures `title`, `company`, `excerpt`, `locations`, `remoteEligible`, `geoRestrictions`, `employmentTypes`, `salary` (`min`, `max`, `currency`, `period`), `requiredSkills`, `publishedAt`, `updatedAt`, `applicationUrl`, `visaSponsorship`, `timezones`, `workingHourOverlap`, `seniority`, `language`, `fieldStates`, and `sources` (`provider`, `url`, `postingId`, optional `employerRequisitionId` and `requisitionScopeConfirmed`, `retrievedAt`, `evidence[]`).
  - **Epistemic clarity & field-state consistency**: `fieldStates` and `evidence[].status` distinguish `"confirmed"`, `"inferred"`, `"unknown"`, and `"conflicting"` information. Schema validation rejects `"confirmed"` or `"inferred"` states on null/empty fields (while allowing structured `geoEligibility` / `publishedWindow` to back their corresponding states). When `fieldStates` omits a key, non-null (and non-empty array) values default to `"confirmed"` and null/empty values default to `"unknown"` for backward compatibility. Explicit `"unknown"` and `"conflicting"` states are never upgraded to confirmed facts.
- **Result envelope** (`SearchResult`, `schemaVersion: 1`):
  - Returns `opportunities` (`job`, `score`, `matchStatus: "confirmed" | "uncertain"`, optional `uncertainFields`, and `contributions`), `metadata` (`executionId`, `status`, `providers`, `counts`, `usage`, optional `expansion`, and optional additive `responseLimit`), and sanitized `errors`.
  - **Response-aware result budgeting (`metadata.responseLimit`)**: Hosted agent runtimes (`@workspace/agent-runtime`) fit results deterministically within `hostBounds.maxResponseBytes` (accounting for the complete MCP wire envelope including text summaries, `structuredContent`, JSON-RPC envelope, and SSE framing) by retaining the longest top-ranked prefix of complete opportunities without re-ranking, stripping fields from retained opportunities, or issuing extra upstream requests. When output is byte-limited, `metadata.status` continues to reflect provider execution status (`"complete"` | `"partial"` | `"failed"`), `metadata.counts.returned` matches `opportunities.length`, and `metadata.responseLimit` explicitly reports `{ limited: true, reason: "response-byte-limit", maxResponseBytes, originalCount, returnedCount, omittedCount }`. If even zero opportunities cannot fit, the runtime returns a bounded structured `RESPONSE_TOO_LARGE` error preserving execution status and usage accounting.

## Search lifecycle and execution policies

1. **Plan & capability-aware filter pushdown**: Validate request, policy, and optional LLM selection before any dispatch. Capture one UTC reference instant for ranking. `planFilterPushdown` / `supportedFilters` distinguish upstream-supported filters from inclusive-safe filters (`capabilities.inclusiveSafeFilters`): under `unknownPolicy: "include"`, upstream filters not explicitly declared inclusive-safe are withheld and evaluated locally so upstream APIs do not drop candidates with unknown or inferred eligibility. Providers may optionally implement `planExecution(context)` to produce bounded, deterministic `ProviderExecutionUnit` lists (validated against `EXECUTION_LIMITS.maxPlannedUnitsPerProvider: 50` and `EXECUTION_LIMITS.maxTotalPlannedUnits: 200`) without leaking provider-specific terminology into Core.
2. **Bounded dispatch, fair unit scheduling & candidate pool separation**: Schedule pages and planned units through an abort-aware FIFO concurrency queue (`concurrency: 3`, `requestBudget: 3` per provider, optional `totalRequestBudget`, `retries: 1`, `retryJitterRatio: 0`, `timeoutMs: 8000`, `deadlineMs: 30000`). For multi-unit providers, units execute in deterministic priority-tier order (original query across all scopes before LLM-expanded query variants), re-queueing unit-level retries (`unavailable`, `timeout`) and pagination continuations behind untouched units of the same tier so one scope cannot starve others. Candidate retrieval is decoupled from final result limits via `maxResults` (default `25`), `providerPageSize` (defaults to `min(100, max(maxResults, 25))`), `maxCandidates` (defaults to `max(maxResults * 4, 100)`), and `maxCandidatesPerProvider` (defaults to a fair share `ceil(maxCandidates / providerCount)` when multiple providers run). Multi-scope providers allocate per-scope candidate caps deterministically (`ceil(available / effectiveRemainingScopes)`) and automatically redistribute unused capacity from sparse scopes to remaining scopes while strictly enforcing provider and global caps. Providers or scopes hitting candidate caps stop cleanly with `stopReason: "candidate-limit"`. Retries honor `Retry-After` as a lower bound on top of exponential backoff plus optional jitter.
3. **Cross-provider deduplication and field reconciliation**. Core indexes original observations by provider-local posting, canonical posting URL and confirmed employer-scoped requisition, in that order. Within each stage it follows compatible links and combines a connected component only if all its members are pairwise compatible. Hard company, requisition and provider posting conflicts always veto a merge. Only a shared provider posting can bypass title and location checks. Earlier groups remain indivisible. See [search identity rules](search.md#deduplication-ranking-and-field-states).

   Reconciliation runs once. On merged sources, `requisitionScopeConfirmed` records whether the original observation supplied a confirmed employer for that ID. Legacy multi-source records without this provenance cannot establish scope. Before ranking and filtering, Core marks keys shared by distinct groups. Two summaries cannot resolve the same historical dispute through a fresh intermediary. An independent shared key can still match them. The optional `disputedIdentities` list covers all retained keys of a type, including older records whose precise disputed keys are unknown. For mixed cases, only affected links and IDs carry `applicationUrlDisputed`, `sources[].urlDisputed` or `sources[].postingIdDisputed`. These flags follow the observations through JSON and source reordering. Legacy permalink collisions only affect fallback IDs. The runtime also uses this information for [stable opportunity IDs](search.md#stable-opportunity-ids).

   Merge records deterministically with field-specific policies: union `requiredSkills`, select the most informative `excerpt`, preserve bounded complementary internal searchable content (`mergeSearchableContents`), take chronological latest `updatedAt`, reconcile `publishedAt` and `publishedWindow` together without silently dropping conflicting temporal windows, explicitly reconcile structured `geoEligibility` and legacy `geoRestrictions` without losing exclusions or promoting inferred claims, resolve location aliases/specificity (e.g. `"London"` + `"London, UK"` -> `"London, UK"`) while flagging disjoint locations as `"conflicting"`, reconcile compatible partial salary ranges, and apply confirmed-over-inferred precedence without discarding contradictory observations (downgrading contested confirmed values to `"inferred"` and attaching conflicting evidence; confirmed-vs-confirmed disagreement yields `null` + `"conflicting"`). Repeated observations of a provider posting link its origin URLs for corroboration. A second provider returning one of those same origins does not establish independent corroboration.
4. **Unified 6-state filtering**: Every eligibility filter (`remote`, `visaSponsorship`, `locations`, `geoRestrictions`, `employmentTypes`, `language`, `publishedFrom`/`publishedUntil`) evaluates into one of six states, and non-confirmed `candidateClassification` uncertainty propagates into `matchStatus: "uncertain"` (`uncertainFields: ["candidateClassification"]`) even when no eligibility filters are requested (excluded under `"confirmed-only"`):

   | Evidence state     | `strict` (default)    | `confirmed-only`      | `include`             |
   | ------------------ | --------------------- | --------------------- | --------------------- |
   | Confirmed match    | Include (`confirmed`) | Include (`confirmed`) | Include (`confirmed`) |
   | Confirmed mismatch | Exclude               | Exclude               | Exclude               |
   | Inferred match     | Include (`uncertain`) | Exclude               | Include (`uncertain`) |
   | Inferred mismatch  | Exclude               | Exclude               | Include (`uncertain`) |
   | Unknown            | Exclude               | Exclude               | Include (`uncertain`) |
   | Conflicting        | Exclude               | Exclude               | Include (`uncertain`) |

5. **Explainable default ranking & preference composition**: Poros composes ranking signals deterministically via `preferences.mode` (`"augment"` default, or `"replace"`). In `"augment"` mode, caller-provided preferences (default weight `0.25` unless overridden in `preferences.weights`) augment the default profile combining `queryRelevance` (`0.35`), `titleRelevance` (`0.20`), `evidenceQuality` (`0.15`), `sourceReliability` (`0.10`), `recency` (`0.10`, neutral `0.5` when publication date is unknown or non-confirmed), and `eligibilityCertainty` (`0.10`) so supplying a preference like `skills` does not silently disable search relevance. Default criteria can be explicitly disabled with `prefer*: false`, each criterion appears at most once, and callers needing exact v0.1.1 replacement behavior can set `preferences.mode: "replace"`. Source corroboration distinguishes repeated query variants and same-URL multi-provider retrieval from independent source corroboration. Weight sums are scaled by `maxWeight` for numerical stability, and score ties break by `confirmed` before `uncertain` and deterministic posting identity.

## Temporal precision, geography, and keyword matching

- **Temporal precision (`publishedWindow`)**: Distinguishes `"exact"`, `"date-only"`, `"relative"`, `"approximate"`, and `"unknown"` publication times while keeping `publishedAt` separate from `updatedAt`, `discovered_at`, `indexed_at`, and `retrievedAt`. Rejects impossible Gregorian calendar dates (such as `2026-02-30`). Date-only values preserve a bounded UTC day interval `[00:00:00Z, 23:59:59.999Z]` rather than false midnight precision. Calendar-day phrases (`today`, `yesterday`, `今天`, `昨天`) are distinguished from rolling-duration phrases (`just posted`, `14 hours ago`, `2 days ago`, `30+ days ago`, `刚刚`, `2天前`), honoring reliable source timezone offsets when provided and falling back to conservative timezone-spanning envelopes when the source timezone is unknown. Intervals partially overlapping a requested `[publishedFrom, publishedUntil]` boundary evaluate as uncertain rather than falsely excluding or confirming.
- **Geographic eligibility (`geoEligibility` & `geoRestrictions`)**: Conservatively normalizes equivalent names for the same jurisdiction (`CN` / `China` / `Mainland China` / `中国大陆`, `US` / `United States`, `UK` / `United Kingdom`) without collapsing distinct territories (`HK`, `TW`, `MO` stay distinct from `CN`; `UK` stays distinct from `EU`). Explicit reconciliation across duplicate sources preserves country exclusions regardless of record order, distinguishes missing exclusion info from explicitly confirmed no-exclusions (`exclusionsConfirmed: true`), never promotes inferred geographic exclusions to confirmed facts, never blindly unions conflicting allowed countries or exclusions, and keeps broad regional eligibility (such as `APAC` vs `CN`) uncertain rather than falsely confirmed or falsely excluded.
- **Keyword matching & bounded searchable content**: Uses Unicode NFKC normalization and technical-symbol-aware token/phrase matching (`C++`, `C#`, `Go`, `React`, `Next.js`, `Node.js`, `TypeScript`, plus CJK matching and conservative aliases like `golang`/`go`, `k8s`/`kubernetes`) without substring false positives (`Go` will not match `Google`). Adapters attach bounded internal searchable text (up to 32 KiB per opportunity) via `attachSearchableContent` and deduplication preserves non-duplicate complementary segments across sources within the same 32 KiB cap without exposing raw full text in JSON envelopes or altering display `excerpt`.

## Execution status semantics, scope metadata, and resource safety

- **Provider & scope execution statuses**: `ProviderExecution.status` distinguishes `"complete"`, `"partial"`, `"skipped"` (`attempts === 0`, e.g. skipped before dispatch due to global budget, global candidate cap, or pre-dispatch cancellation), and `"failed"`. `stopReason` distinguishes `"exhausted"`, `"budget"`, `"candidate-limit"`, `"unauthorized"`, `"deadline"`, `"cancelled"`, `"repeated-cursor"`, and `"error"`. Providers that implement `planExecution` also emit additive metadata on `ProviderExecution`: `strategy`, `plannedUnits`, `executedUnits`, `skippedUnits`, `configuredScopes`, and (when units carry logical groups) `scopes: ScopeExecution[]` (`scope`, `status`, `plannedUnits`, `executedUnits`, `attempts`, `retrieved`, `valid`, `stopReason`, optional `errorCodes`). Errors originating from a scoped unit include optional `scope` provenance on `SearchError`.
- **Partial vs provider-wide failures**: Scope-level failures (`unavailable`, `timeout`, `invalid-response`, `invalid-request`) affect only the failing unit while unrelated scopes continue and preserve successful candidates. Provider-wide terminal failures (`unauthorized`, non-retryable `rate-limited` such as HTTP `402`, exhausted `429` retries, `cancelled`, or expired `deadline`) immediately stop dispatching queued units for that provider and mark unexecuted scopes as `"skipped"` with the corresponding `stopReason`. Completed searches with zero matches return `status: "complete"` (CLI exit `0`).
- **Resource bounds & execution surfaces**: `searchRequestSchema` and `executionPolicySchema` enforce Core upper bounds (`EXECUTION_LIMITS`: query length ≤ 512, filter terms ≤ 128 chars / ≤ 25 items, providers ≤ 32, concurrency ≤ 32, `maxResults` ≤ 500, `maxCandidates` ≤ 5000, `providerPageSize` ≤ 250, `requestBudget` ≤ 50, `totalRequestBudget` ≤ 200, `maxPlannedUnitsPerProvider` ≤ 50, `maxTotalPlannedUnits` ≤ 200, `retries` ≤ 5, weights ≤ `1_000_000`, HTTP responses ≤ 4 MiB default). Poros preserves an explicit boundary across execution surfaces while sharing `executeAssembledSearch` / `assembleSearchRuntime`:
  - **Trusted local CLI (`apps/cli`)**: Defaults to Direct mode and enforces Core `EXECUTION_LIMITS` without hosted MCP clamping or hosted response-byte truncation.
  - **Local stdio MCP (`apps/mcp-local`)** and **Hosted remote MCP (`apps/mcp-worker`)**: Default to Gateway mode (remote is Gateway-only) and enforce `DEFAULT_AGENT_HOST_BOUNDS` (`HOSTED_EXECUTION_BOUNDS`: `maxProviders: 8`, `maxRequestBudget: 5`, `maxTotalRequestBudget: 25`, `maxRetries: 2`, generic `maxTimeoutMs: 10_000`, `maxDeadlineMs: 30_000`, `maxProviderPageSize: 50`), intersected with per-principal Gateway `/v1/capabilities` limits and a single non-resetting request lifecycle deadline (`createRequestLifecycle`). Provider-specific ceilings such as SerpApi can exceed the generic timeout; see [search guide](search.md#timeouts).
  - **Known budget limitation**: Running all 5–7 per-scope web discovery scopes (or combining multiple scopes with LLM query expansion, which can multiply planned units up to 3×) can exceed the default hosted `maxRequestBudget: 5`, causing remaining units to stop cleanly with `stopReason: "budget"`. Named profiles `quick`, `standard`, and `deep` select bounds inside that model. They do not remove the hosted ceilings or the Gateway quota.

## Optional query expansion

Inject `QueryExpander` implementations into `SearchEngine` and select one via `options.llm`. Omit `options.llm` for fully deterministic, model-free search.

```ts
import { SearchEngine } from "@workspace/core";
import {
  createOpenAICompatibleQueryExpander,
  environmentLlmCredentialResolver,
} from "@workspace/llm";

const expander = createOpenAICompatibleQueryExpander(
  { baseUrl: "https://api.openai.com/v1" },
  { resolveCredential: environmentLlmCredentialResolver(process.env) },
);
const engine = new SearchEngine(registry, undefined, [expander]);
const result = await engine.search(
  { query: "Frontend Engineer" },
  {
    providers: ["greenhouse"],
    llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
  },
);
```

- `@workspace/llm` ships `createMockQueryExpander` (offline deterministic fixtures) and `createOpenAICompatibleQueryExpander` (works with OpenAI and any HTTPS OpenAI-compatible Chat Completions endpoint via runtime credential resolution).
- Expansion runs at most once per search, bounded to `min(timeoutMs, remaining / 2)` and at most 2 distinct variants (`max_tokens` capped, strict JSON output schema validated). On credential failure, timeout, HTTP error, or invalid output, Poros falls back to the original query with a sanitized `query-expansion` diagnostic.

## Security boundary (Phase 2 Trusted Gateway readiness)

Poros strictly separates **untrusted search requests** (`SearchRequest`: query, filters, preferences) from **trusted host configuration** (provider registry, adapter options, upstream origins, credential environment variables, and execution policy bounds):

- Untrusted callers must never select arbitrary `baseUrl` origins or `credentialEnvVar` names. Local CLI users may customize OpenAI-compatible endpoints via local config, while hosted Gateways should pass `deps.hostPolicy` (`OpenAICompatibleHostPolicy`: `allowedBaseUrlOrigins`, `allowedCredentialEnvVars`) to `createOpenAICompatibleQueryExpander` and clamp caller policies with `enforceExecutionPolicyBounds(policy, HOSTED_EXECUTION_BOUNDS)`.
- Credentials stay strictly in runtime resolvers (`resolveCredential`), never in request or provider config schemas, and secret redaction inspects both user-facing fields and bounded internal searchable content. Retrieved job text is sanitized untrusted display data. [Roadmap](roadmap.md)

## Optional provider follow-ups

After ordinary collection, Core schedules one-hop discovery from bounded seed lists. It deduplicates all candidates, ranks preliminary matches allowing unknowns, applies inferred observations to missing fields, then runs configured publication verification and the original final filters and ranking. The same page scheduler, provider executor and shared deadline govern follow-ups. Only provider adapters interpret HTTP payloads. The Gateway transports validated seeds and observations separately from job rows. See [search quality](search-quality.md).
