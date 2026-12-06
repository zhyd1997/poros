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
  - `filters`: optional `locations`, `geoRestrictions`, `employmentTypes` (`full-time`, `part-time`, `contract`, `freelance`, `contract-to-hire`, `paid-open-source`), `remote`, `visaSponsorship`, `language`, `includeKeywords`, `excludeKeywords`, `publishedFrom`, `publishedUntil`, and `unknownPolicy` (`"strict"` default, or `"include"`).
  - `preferences`: optional `skills`, `employmentTypes`, `locations`, `geoRestrictions`, `remote`, `visaSponsorship`, `timezones`, `workingHourOverlap`, `seniority`, `preferRecent`, `preferQueryRelevance`, `preferEvidenceQuality`, `preferSourceReliability`, and `weights` (positive finite weights per criterion).
- **Job opportunity** (`jobOpportunitySchema`):
  - Captures `title`, `company`, `excerpt`, `locations`, `remoteEligible`, `geoRestrictions`, `employmentTypes`, `salary` (`min`, `max`, `currency`, `period`), `requiredSkills`, `publishedAt`, `updatedAt`, `applicationUrl`, `visaSponsorship`, `timezones`, `workingHourOverlap`, `seniority`, `language`, `fieldStates`, and `sources` (`provider`, `url`, `postingId`, `retrievedAt`, `evidence[]`).
  - **Epistemic clarity**: `fieldStates` and `evidence[].status` distinguish `"confirmed"`, `"inferred"`, `"unknown"`, and `"conflicting"` information. Unknown values stay `null` and are never silently converted to `false`. Remote eligibility is separate from `geoRestrictions`, `updatedAt` and discovery/indexing timestamps are separate from `publishedAt`, and timezone mentions are not treated as confirmed compatibility.
- **Result envelope** (`SearchResult`, `schemaVersion: 1`):
  - Returns `opportunities` (`job`, `score`, `matchStatus: "confirmed" | "uncertain"`, optional `uncertainFields`, and `contributions`), `metadata` (`executionId`, `status`, `providers`, `counts`, `usage`, optional `expansion`), and sanitized `errors`.

## Search lifecycle and execution policies

1. **Plan & validate**: Validate request, policy, and optional LLM selection before any dispatch. Capture one UTC reference instant for ranking and forward only filters each provider advertises (`unknownPolicy` is local-only).
2. **Bounded dispatch**: Schedule pages through an abort-aware FIFO concurrency queue (`concurrency: 3`, `requestBudget: 3` per provider, optional `totalRequestBudget` across all providers, `retries: 1`, `retryJitterRatio: 0`, `timeoutMs: 8000`, `deadlineMs: 30000`, `maxResults: 25`). Retries honor `Retry-After` as a lower bound on top of exponential backoff plus optional jitter. Dispatched attempts that time out or throw still count toward `usage.requests` and force unknown cost (`null`) rather than falsely reporting zero cost.
3. **Cross-provider deduplication**: Validate rows individually (isolating malformed rows). Merge compatible postings across provider-scoped IDs and canonicalized ATS URLs (Greenhouse `boards`/`job-boards` host equivalence, Lever `/apply` and Ashby `/application` stripping, Workday, SmartRecruiters, and tracking-parameter removal) while keeping distinct requisitions separate even when title and company match. Record conflicting fields as `null` with `fieldStates[field] = "conflicting"` and preserve each source's evidence.
4. **Local filtering & explainable ranking**: Recheck all filters locally. Under `"strict"` (default), unknown fields fail the corresponding filter; under `"include"`, unknown or inferred fields remain eligible and are tagged `matchStatus: "uncertain"` with `uncertainFields` while confirmed contradicting values are still excluded. Score requested criteria using equal weights by default or caller-supplied `weights`, breaking score ties by `confirmed` before `uncertain` and then deterministic posting identity.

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

## Security boundary

Trusted hosts own credentials, allowed origins, and execution budgets. Retrieved job text is sanitized untrusted display data. A future Gateway can construct the exact same `ProviderRegistry`, adapters, and `SearchEngine` server-side while exposing only validated search inputs and versioned result envelopes. [Roadmap](roadmap.md)
