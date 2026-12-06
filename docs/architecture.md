# Search architecture

`@workspace/core` owns request/result schemas, provider scheduling, cross-provider deduplication, filtering, explainable ranking, and usage accounting. The host registers search adapters from `@workspace/providers` (or custom implementations of `SearchProvider`) and optional query expanders from `@workspace/llm`. The engine runs standalone without a database, web server, or mandatory LLM.

## Package boundaries

```text
apps/cli → @workspace/core
         → @workspace/providers → @workspace/core
         → @workspace/llm       → @workspace/core
```

Core stays independent of specific provider IDs, HTTP transports, credentials, model vendors, the CLI, and the web/database workspaces. `builtInProviders` in `@workspace/providers` supplies declarative provider metadata and factories so hosts (such as the CLI or a future Gateway) can discover and validate adapters without hardcoded branching.

## Request, opportunity, and result schemas

- **Search request** (`searchRequestSchema`):
  - `query`: required non-empty search text.
  - `filters`: optional `locations`, `geoRestrictions`, `employmentTypes` (`full-time`, `part-time`, `contract`, `freelance`, `contract-to-hire`, `paid-open-source`), `remote`, `visaSponsorship`, `language`, `includeKeywords`, `excludeKeywords`, `publishedFrom`, `publishedUntil`, and `unknownPolicy` (`"strict"` default, `"confirmed-only"`, or `"include"`).
  - `preferences`: optional `skills`, `employmentTypes`, `locations`, `geoRestrictions`, `remote`, `visaSponsorship`, `timezones`, `workingHourOverlap`, `seniority`, `preferRecent`, `preferQueryRelevance`, `preferEvidenceQuality`, `preferSourceReliability`, and `weights` (positive finite weights per criterion, including `titleRelevance` and `eligibilityCertainty`).
- **Job opportunity** (`jobOpportunitySchema`):
  - Captures `title`, `company`, `excerpt`, `locations`, `remoteEligible`, `geoRestrictions`, `employmentTypes`, `salary` (`min`, `max`, `currency`, `period`), `requiredSkills`, `publishedAt`, `updatedAt`, `applicationUrl`, `visaSponsorship`, `timezones`, `workingHourOverlap`, `seniority`, `language`, `fieldStates`, and `sources` (`provider`, `url`, `postingId`, `retrievedAt`, `evidence[]`).
  - **Epistemic clarity & field-state consistency**: `fieldStates` and `evidence[].status` distinguish `"confirmed"`, `"inferred"`, `"unknown"`, and `"conflicting"` information. Schema validation rejects `"confirmed"` or `"inferred"` states on null/empty fields. When `fieldStates` omits a key, non-null (and non-empty array) values default to `"confirmed"` and null/empty values default to `"unknown"` for backward compatibility. Explicit `"unknown"` and `"conflicting"` states are never upgraded to confirmed facts.
- **Result envelope** (`SearchResult`, `schemaVersion: 1`):
  - Returns `opportunities` (`job`, `score`, `matchStatus: "confirmed" | "uncertain"`, optional `uncertainFields`, and `contributions`), `metadata` (`executionId`, `status`, `providers`, `counts`, `usage`, optional `expansion`), and sanitized `errors`.

## Search lifecycle and execution policies

1. **Plan & capability-aware filter pushdown**: Validate request, policy, and optional LLM selection before any dispatch. Capture one UTC reference instant for ranking. `planFilterPushdown` / `supportedFilters` distinguish upstream-supported filters from inclusive-safe filters (`capabilities.inclusiveSafeFilters`): under `unknownPolicy: "include"`, upstream filters not explicitly declared inclusive-safe are withheld and evaluated locally so upstream APIs do not drop candidates with unknown or inferred eligibility.
2. **Bounded dispatch & candidate pool separation**: Schedule pages through an abort-aware FIFO concurrency queue (`concurrency: 3`, `requestBudget: 3` per provider, optional `totalRequestBudget`, `retries: 1`, `retryJitterRatio: 0`, `timeoutMs: 8000`, `deadlineMs: 30000`). Candidate retrieval is decoupled from final result limits via `maxResults` (default `25`), `providerPageSize` (defaults to `min(100, max(maxResults, 25))`), `maxCandidates` (defaults to `max(maxResults * 4, 100)`), and `maxCandidatesPerProvider` (defaults to a fair share `ceil(maxCandidates / providerCount)` when multiple providers run). Providers hitting candidate caps stop cleanly with `stopReason: "candidate-limit"`. Retries honor `Retry-After` as a lower bound on top of exponential backoff plus optional jitter.
3. **Cross-provider deduplication & field-specific merging**: Validate rows individually. Compute canonical deduplication URLs (Greenhouse US/EU, Lever, Ashby, Workday, SmartRecruiters, Workable, Recruitee, Teamtailor, GitHub Issues/Discussions, HN, V2EX, Eleduck) while preserving original `applicationUrl` and `sources[].url` with functional query parameters intact and stripping only known tracking parameters. Merge records deterministically with field-specific policies: union `requiredSkills`, select the most informative `excerpt`, take chronological latest `updatedAt`, reconcile same-day date-only vs precise `publishedAt`, resolve location aliases/specificity (e.g. `"London"` + `"London, UK"` -> `"London, UK"`) while flagging disjoint locations as `"conflicting"`, reconcile compatible partial salary ranges, and apply confirmed-over-inferred precedence without discarding contradictory observations (downgrading contested confirmed values to `"inferred"` and attaching conflicting evidence; confirmed-vs-confirmed disagreement yields `null` + `"conflicting"`).
4. **Unified 6-state filtering**: Every eligibility filter (`remote`, `visaSponsorship`, `locations`, `geoRestrictions`, `employmentTypes`, `language`, `publishedFrom`/`publishedUntil`) evaluates into one of six states:

   | Evidence state | `strict` (default) | `confirmed-only` | `include` |
   | --- | --- | --- | --- |
   | Confirmed match | Include (`confirmed`) | Include (`confirmed`) | Include (`confirmed`) |
   | Confirmed mismatch | Exclude | Exclude | Exclude |
   | Inferred match | Include (`uncertain`) | Exclude | Include (`uncertain`) |
   | Inferred mismatch | Exclude | Exclude | Include (`uncertain`) |
   | Unknown | Exclude | Exclude | Include (`uncertain`) |
   | Conflicting | Exclude | Exclude | Include (`uncertain`) |

5. **Explainable default ranking & overrides**: When no explicit ranking preferences are configured, Poros applies a deterministic default profile combining `queryRelevance` (`0.35`), `titleRelevance` (`0.20`), `evidenceQuality` (`0.15`), `sourceReliability` (`0.10`), `recency` (`0.10`, neutral `0.5` when publication date is unknown or non-confirmed), and `eligibilityCertainty` (`0.10`). Source corroboration distinguishes repeated query variants and same-URL multi-provider retrieval from independent source corroboration. Callers can override criteria and relative weights via `preferences` and `preferences.weights`; weight sums are scaled by `maxWeight` for numerical stability. Score ties break by `confirmed` before `uncertain` and deterministic posting identity.

## Temporal precision, geography, and keyword matching

- **Temporal precision (`publishedWindow`)**: Distinguishes `"exact"`, `"date-only"`, `"relative"`, `"approximate"`, and `"unknown"` publication times while keeping `publishedAt` separate from `updatedAt`, `discovered_at`, `indexed_at`, and `retrievedAt`. Date-only values preserve a bounded UTC day interval `[00:00:00Z, 23:59:59.999Z]` rather than false midnight precision; relative phrases (e.g. `"2 days ago"`, `"14 hours ago"`) derive intervals against the search execution's fixed `referenceTime`. Intervals partially overlapping a requested `[publishedFrom, publishedUntil]` boundary evaluate as uncertain rather than falsely excluding or confirming.
- **Geographic eligibility (`geoEligibility` & `geoRestrictions`)**: Conservatively normalizes equivalent names for the same jurisdiction (`CN` / `China` / `Mainland China` / `中国大陆`, `US` / `United States`, `UK` / `United Kingdom`) without collapsing distinct territories (`HK`, `TW`, `MO` stay distinct from `CN`; `UK` stays distinct from `EU`). Supports explicit exclusions (`Worldwide` excluding specific countries) and keeps broad regional eligibility (such as `APAC` vs `CN`) uncertain rather than falsely confirmed or falsely excluded.
- **Keyword matching & bounded searchable content**: Uses Unicode NFKC normalization and technical-symbol-aware token/phrase matching (`C++`, `C#`, `Go`, `React`, `Next.js`, `Node.js`, `TypeScript`, plus CJK matching and conservative aliases like `golang`/`go`, `k8s`/`kubernetes`) without substring false positives (`Go` will not match `Google`). Adapters attach bounded internal searchable text (up to 32 KiB per opportunity) via `attachSearchableContent` so keyword filtering and relevance scoring inspect full descriptions without exposing raw full text in JSON envelopes or persisting it.

## Execution status semantics and resource safety

- **Provider execution statuses**: `ProviderExecution.status` distinguishes `"complete"`, `"partial"`, `"skipped"` (`attempts === 0`, e.g. skipped before dispatch due to global budget, global candidate cap, or pre-dispatch cancellation), and `"failed"`. `stopReason` distinguishes `"exhausted"`, `"budget"`, `"candidate-limit"`, `"unauthorized"`, `"deadline"`, `"cancelled"`, `"repeated-cursor"`, and `"error"`. Completed searches with zero matches return `status: "complete"` (CLI exit `0`).
- **Resource bounds**: `searchRequestSchema` and `executionPolicySchema` enforce documented upper bounds (`EXECUTION_LIMITS`: query length ≤ 512, filter terms ≤ 128 chars / ≤ 25 items, providers ≤ 32, concurrency ≤ 32, `maxResults` ≤ 500, `maxCandidates` ≤ 5000, `providerPageSize` ≤ 250, `requestBudget` ≤ 50, `totalRequestBudget` ≤ 200, `retries` ≤ 5, weights ≤ `1_000_000`, HTTP responses ≤ 4 MiB default). Future multi-tenant hosts can clamp policies further using `enforceExecutionPolicyBounds(policy, HOSTED_EXECUTION_BOUNDS)`.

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
  { providers: ["greenhouse"], llm: { provider: "openai-compatible", model: "gpt-4o-mini" } },
);
```

- `@workspace/llm` ships `createMockQueryExpander` (offline deterministic fixtures) and `createOpenAICompatibleQueryExpander` (works with OpenAI and any HTTPS OpenAI-compatible Chat Completions endpoint via runtime credential resolution).
- Expansion runs at most once per search, bounded to `min(timeoutMs, remaining / 2)` and at most 2 distinct variants (`max_tokens` capped, strict JSON output schema validated). On credential failure, timeout, HTTP error, or invalid output, Poros falls back to the original query with a sanitized `query-expansion` diagnostic.

## Security boundary (Phase 2 Trusted Gateway readiness)

Poros strictly separates **untrusted search requests** (`SearchRequest`: query, filters, preferences) from **trusted host configuration** (provider registry, adapter options, upstream origins, credential environment variables, and execution policy bounds):

- Untrusted callers must never select arbitrary `baseUrl` origins or `credentialEnvVar` names. Local CLI users may customize OpenAI-compatible endpoints via local config, while hosted Gateways should pass `deps.hostPolicy` (`OpenAICompatibleHostPolicy`: `allowedBaseUrlOrigins`, `allowedCredentialEnvVars`) to `createOpenAICompatibleQueryExpander` and clamp caller policies with `enforceExecutionPolicyBounds(policy, HOSTED_EXECUTION_BOUNDS)`.
- Credentials stay strictly in runtime resolvers (`resolveCredential`), never in request or provider config schemas, and secret redaction inspects both user-facing fields and bounded internal searchable content. Retrieved job text is sanitized untrusted display data. [Roadmap](roadmap.md)
