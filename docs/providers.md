# Search providers

Build with `pnpm --filter @workspace/providers... build`. Register adapter instances with `ProviderRegistry` (or use `builtInProviders` for catalog-driven discovery) and select provider IDs on each search.

```ts
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  createExaProvider,
  createGreenhouseProvider,
  createJobsPipeProvider,
  environmentCredentialResolver,
} from "@workspace/providers";

const deps = { resolveCredential: environmentCredentialResolver(process.env) };
const registry = new ProviderRegistry();
registry.register(createGreenhouseProvider({ boards: ["your-board-token"] }));
registry.register(createExaProvider({}, deps));
registry.register(createJobsPipeProvider({}, deps));

const result = await new SearchEngine(registry).search(
  { query: "frontend engineer" },
  { providers: ["greenhouse", "exa", "jobspipe"] },
);
```

See [JobsPipe filter semantics, optional Exa follow-ups and evaluation](search-quality.md). Both Exa features are disabled by default.

## Provider capability matrix

| Provider         | Category   | Status                        | Auth / Credential Env                                | Pagination              | Upstream Filters                                                           | Key Options                                                                                                                                                                                                                                                          |
| ---------------- | ---------- | ----------------------------- | ---------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exa`            | Web search | Implemented, offline verified | `x-api-key` (`EXA_API_KEY`)                          | No                      | None                                                                       | `scopeStrategy` (`combined` default \| `per-scope`), `scopes`, `includeDomains`, `excludeDomains`, `searchType`, `contentMode`, `maxContentCharacters`, `maxResultsPerQuery`, `startPublishedDate`, `endPublishedDate`, `userLocation`, `includeUncertainCandidates`, `enrichment`, `discovery` |
| `firecrawl`      | Web search | Implemented, offline verified | Bearer (`FIRECRAWL_API_KEY`)                         | No                      | None                                                                       | `scopeStrategy` (`combined` default \| `per-scope`), `scopes`, `includeDomains`, `excludeDomains`, `contentMode`, `maxResultsPerQuery`, `tbs`, `country`, `location`, `ignoreInvalidURLs`, `includeUncertainCandidates`                                              |
| `greenhouse`     | ATS        | Implemented, offline verified | Public (none)                                        | Yes (`board:id`)        | None                                                                       | `boards` (required)                                                                                                                                                                                                                                                  |
| `headcount-labs` | Job search | Implemented, offline verified | Bearer (`HEADCOUNTLABS_API_KEY`)                     | Yes (cursor)            | `remote`, `publishedFrom`, `publishedUntil`                                | `country`, `source`                                                                                                                                                                                                                                                  |
| `jobo`           | Job search | Implemented, offline verified | `X-Api-Key` (`JOBO_API_KEY`)                         | Yes (page)              | `remote`, `employmentTypes`, `language`, `publishedFrom`, `publishedUntil` | `sources`, `sort`                                                                                                                                                                                                                                                    |
| `jobpostings`    | Job search | Implemented, offline verified | `x-api-key` (`JOBPOSTINGS_API_KEY`)                  | Yes (cursor)            | `remote`, `employmentTypes`, `publishedFrom`                               | `includeDescription`, `includeAttributed`, `source`                                                                                                                                                                                                                  |
| `jobspipe`       | Job search | Implemented, offline verified | Bearer (`JOBSPIPE_API_KEY`) or `sandbox: true`       | Yes (cursor)            | `remote`, `employmentTypes`, `publishedFrom`, `publishedUntil`             | `sources`, `searchField`, `sandbox`, `countryCodes`, `seniorities`, `excludeTitles`, `excludeDescriptions`, `companyNames`, `partialCompanyNames`, `includeTotalResults` |
| `mock`           | Fixture    | Implemented, offline verified | None                                                 | Yes (offset)            | None                                                                       | `pageSize`                                                                                                                                                                                                                                                           |
| `serpapi`        | Web search | Implemented, offline verified | `api_key` param (`SERPAPI_API_KEY` or `SERPAPI_KEY`) | Yes (`next_page_token`) | `language`                                                                 | `gl`, `hl`, `location`, `googleDomain`                                                                                                                                                                                                                               |
| `theirstack`     | Job search | Implemented, offline verified | Bearer (`THEIRSTACK_API_KEY`)                        | Yes (page)              | `remote`, `employmentTypes`, `publishedFrom`, `publishedUntil`             | `defaultMaxAgeDays` (default 30), `countryCodes`, `companyDomains`                                                                                                                                                                                                   |
| `hiringcafe`     | Job search | **Blocked**                   | N/A                                                  | N/A                     | N/A                                                                        | Not registered (see below)                                                                                                                                                                                                                                           |

### Blocked provider: HiringCafe

HiringCafe is intentionally **not** implemented as a Poros adapter:

- **Technical blocker**: HiringCafe documents remote MCP connectors for ChatGPT and Claude, not a public standalone commercial REST API, OpenAPI contract, or server-side pagination interface.
- **Commercial/legal blocker**: HiringCafe's Terms and Conditions (Section 6) permit personal use and prohibit copying, republication, sale, sublicensing, and redistribution of website material. Poros will not scrape the site or replay undocumented private endpoints.

## Web discovery strategies (`exa` & `firecrawl`)

Both `exa` and `firecrawl` support two configurable execution strategies via `options.scopeStrategy`:

- **`"combined"` (default)**: Preserves existing single-request-per-query-variant behavior. Configured `scopes` are merged into one discovery plan per query variant; existing configurations omitting `scopeStrategy` stay unchanged.
- **`"per-scope"`**: Emits independent bounded `ProviderExecutionUnit`s via `planExecution` so each configured scope (`ats`, `career-sites`, `job-boards`, `community`, `open-source`, `web`, `custom`) receives its own domain rules, deterministic query shaping, candidate classification, and fair candidate share through the Core scheduler.
  - **Domain precedence**: Explicit `excludeDomains` always removes matching domains from every unit (and Firecrawl reserves room for `-site:` clauses inside its 500-char limit). Explicit `includeDomains` is never silently bypassed; when configured, every scope unit stays within that explicit allowlist. Without `includeDomains`, `ats`, `job-boards`, `community`, and `open-source` each use their curated domain lists (omitting any scope whose curated domains were all excluded rather than widening to open web), while `career-sites` and `web` run without a curated allowlist.
  - **Deduplication & request amplification**: Equivalent effective discovery plans (identical shaped query, domain allow/block lists, and acceptance coverage) are deduplicated before dispatch. Theoretical plan size (`scopes × queries`, at most `7 × 3 = 21` units per provider) is strictly bounded by `requestBudget` (default `3`), `providerBudgets`, and `totalRequestBudget`. When 5 scopes run under the default `requestBudget: 3`, Poros dispatches 3 requests, never increases the budget silently, and reports the 2 unexecuted scopes as `skipped` (`stopReason: "budget"`). To execute all 5 scopes, explicitly raise `execution.requestBudget` or `execution.providerBudgets.<id>` (for example `5`).
  - **Provenance separation**: Per-scope candidates attach `discovery_scope` and `origin_type` in `sources[].evidence` alongside `candidate_kind`, keeping requested discovery scope distinct from actual classified opportunity type, original source identity, and retrieval provider.

## Provider notes and limitations

- **Exa** (`POST https://api.exa.ai/search`): Supports configurable `scopeStrategy` (`combined` default or `per-scope`), search scopes (`ats`, `career-sites`, `job-boards`, `community`, `open-source`, `web`, `custom`; defaults to `["ats", "career-sites", "job-boards"]`), domain allow/block lists with deterministic precedence, search modes (`auto`, `lite`, `deep-lite`, `deep`), single-mode content retrieval (`highlights`, `text`, or `none`), and ISO date filters (`startPublishedDate` / `endPublishedDate`). Always issues at most one bounded upstream request per `searchPage` (each `per-scope` unit is scheduled individually by Core). Uses deterministic LLM-free candidate classification to distinguish individual postings, recruitment posts, client-posted freelance projects, and explicitly paid open-source tasks/bounties from career landing pages, aggregate recruitment threads (e.g. HN "Who is hiring?" megathreads), bounty directories, developer self-promotion/job-seeker posts (EN & ZH), explicitly closed/filled postings (including ATS URLs), and unpaid or uncertain-compensation issues, while propagating classification confidence into `fieldStates.candidateClassification` and evidence. Page `publishedDate` is retained in `evidence` as `indexed_at`, never as confirmed job `publishedAt`. Records `costDollars.total` as `estimatedCost` when present and sums cost across executed units.
- **Firecrawl** (`POST https://api.firecrawl.dev/v2/search`): Shares `scopeStrategy`, search-scope definitions, domain precedence, unit deduplication, and deterministic candidate classification with Exa while using Firecrawl's verified `/v2/search` contract (`site:` / `-site:` query operators bounded to 500 chars with space reserved for exclusions, `limit`, `sources: [{ type: "web" }]`, optional `tbs`, `country`, `location`, `ignoreInvalidURLs`, and optional `scrapeOptions` when `contentMode: "markdown"`). Page `metadata.publishedTime` is retained in `evidence` as `page_published_time` (`status: "unknown"`), never substituting for confirmed job `publishedAt`. `creditsUsed` is not converted into a USD cost.
- **Greenhouse** (`GET https://boards-api.greenhouse.io/v1/boards/{board}/jobs?content=true`): Reads one public employer board per call. Maps `updated_at` to `updatedAt` (and `evidence`), `first_published` (when present) to `publishedAt`, and verified optional `requisition_id` to `sources[].employerRequisitionId` (never mapping ATS-internal `internal_job_id`). Because Greenhouse's public job list endpoint often omits `company_name` (`company: null`), `employerRequisitionId` is preserved on the source record while Core withholds cross-provider requisition matching unless `company` is confirmed.
- **Headcount Labs** (`GET https://api.headcountlabs.com/v1/jobs`): Maps upstream `{ state, value }` objects (`known` → `confirmed`, `derived` → `inferred`) and attaches required ODbL 1.0 attribution in `source.evidence`. Verify ODbL/DbCL obligations before publishing merged datasets.
- **Jobo** (`POST https://connect.jobo.world/api/jobs/search`): Supports both live and `jbe_test_` sandbox keys on the same host. Translates `publishedFrom` → `posted_after` and `publishedUntil` → `posted_before` (`conditional-upstream`: pushed upstream under `unknownPolicy: "strict"` / `"confirmed-only"`, withheld for recall under `unknownPolicy: "include"` so unknown-date listings are not dropped upstream). `is_h1b_sponsor: true` confirms visa sponsorship; `false` is kept in `evidence` only so non-US sponsorship is not falsely negated.
- **JobPostings API** (`GET https://api.jobpostingsapi.com/v1/jobs/search`): Defaults to `include_attributed=false` (direct employer ATS only) and `include_description=false`. Rejects contradictory `has_more`/`next_cursor` metadata.
- **JobsPipe** (`POST https://api.jobspipe.dev/v1/jobs/search`): Set `options.sandbox: true` to query the free no-key sandbox (`POST /v1/sandbox/jobs/search`) for sample schema verification. Translates `publishedFrom` / `publishedUntil` as `conditional-upstream`.
- **SerpApi** (`GET https://serpapi.com/search.json?engine=google_jobs`): Keeps `api_key` isolated from all outputs/errors, uses only opaque `next_page_token` (never follows raw pagination URLs), and preserves relative `posted_at` strings (e.g. `"Just posted"`, `"14 hours ago"`, `"2 days ago"`, `"30+ days ago"`) in `evidence` (`relative_posted_at`) which Core reconciles into `publishedWindow` and `temporalStatus` without fabricating exact ISO timestamps. Catalog default timeout profile is `18000` ms (bounded by `20000` ms hosted ceiling via `GATEWAY_PROVIDER_TIMEOUTS_JSON`) so slower Google Jobs aggregations do not prematurely time out at the 8–10s global default.
- **TheirStack** (`POST https://api.theirstack.com/v1/jobs/search`): Automatically enforces TheirStack's mandatory date/company filter requirement via `defaultMaxAgeDays` (default 30) when no date filter or `companyDomains` is provided, strips commas from `job_title_or` to prevent HTTP 422, and uses `workplace_types_or`. Note that because TheirStack requires a date window or company domain filter upstream, searches under `unknownPolicy: "include"` remain subject to that upstream constraint unless `companyDomains` is set.
- **Employer requisition identifiers (`sources[].employerRequisitionId`)**: Greenhouse `requisition_id` is currently the only verified built-in mapping. The adapter omits malformed, placeholder or non-string IDs without dropping the listing. Core checks for control characters before whitespace normalization, requires a letter or digit and limits trimmed and normalized IDs to 128 code units. Aggregator posting fields such as `jobo` `external_id`, `headcount-labs` `postings[].source_posting_id`, and `jobpostings` `source.job_id` hold provider- or ATS-local posting IDs rather than verified employer requisition references and remain unmapped, and adapters never heuristically extract requisition numbers from URLs or descriptions.

## Filter capability modes and temporal verification

- **Filter capability modes**: `poros_list_providers` and `poros_validate_request` distinguish:
  - `hybrid`: supported upstream and safe for inclusive recall (pushed upstream and verified locally).
  - `conditional-upstream`: supported upstream (e.g., `publishedFrom`/`publishedUntil` on `jobo`, `jobspipe`, `theirstack`, `headcount-labs`, `jobpostings`), pushed upstream under `unknownPolicy: "strict"` / `"confirmed-only"` and withheld into `withheldForRecallFilters` (not `unsupportedLocalOnlyFilters`) under `unknownPolicy: "include"`.
  - `local-only`: enforced deterministically in Poros Core after retrieval.
- **Optional public-page publication verification**: Disabled by default. When enabled (`verification: { enabled: true, maxRequests: 3 }`), Poros Core invokes an SSRF-hardened verifier (`createPublicPagePublicationVerifier`: HTTPS-only, default port, no credentials/private IPs/metadata hosts, validated manual redirects up to 2 hops, `Content-Type` allowlist, 512 KiB read cap) to extract publication metadata with precedence: ATS metadata (`first_published`) > JSON-LD `JobPosting.datePosted` > labeled `<time datetime>` > conservative visible publication date > relative phrase > unknown, alongside conservative `listingAvailability` (`removed` on 404/410, `expired` on past `validThrough`, `closed` on explicit closed notices, `unknown` on generic HTTP 200).

## Security, transport, and credentials

All HTTP adapters use fixed HTTPS origins, `redirect: "manual"`, `credentials: "omit"`, a 4 MiB decoded response limit, injected `fetch`/`now`, and runtime credential resolvers. HTTP `402` (exhausted credits/wallet) maps to non-retryable `rate-limited`. Every credentialed adapter verifies that resolved secrets do not echo into returned opportunities or diagnostics.

## Offline tests and opt-in live verification

Run `pnpm --filter @workspace/providers test` for offline contract tests (synthetic fixtures, zero network calls).

Live checks are strictly opt-in and never run during `pnpm test` or CI. Build first with `pnpm --filter poros-cli... build`, then run one provider explicitly:

```sh
# Public / zero-cost checks
POROS_GREENHOUSE_BOARD=your-board-token pnpm --filter @workspace/providers test:live greenhouse
pnpm --filter @workspace/providers test:live jobspipe-sandbox

# Credentialed checks (may consume API credits or free-tier quota)
EXA_API_KEY=... pnpm --filter @workspace/providers test:live exa
FIRECRAWL_API_KEY=... pnpm --filter @workspace/providers test:live firecrawl
HEADCOUNTLABS_API_KEY=... pnpm --filter @workspace/providers test:live headcount-labs
JOBO_API_KEY=... pnpm --filter @workspace/providers test:live jobo
JOBPOSTINGS_API_KEY=... pnpm --filter @workspace/providers test:live jobpostings
JOBSPIPE_API_KEY=... pnpm --filter @workspace/providers test:live jobspipe
SERPAPI_API_KEY=... pnpm --filter @workspace/providers test:live serpapi
THEIRSTACK_API_KEY=... pnpm --filter @workspace/providers test:live theirstack

# Optional LLM live check
OPENAI_API_KEY=... POROS_LLM_MODEL=gpt-4o-mini pnpm --filter @workspace/llm test:live
```

## Add a new provider

1. Verify the standalone REST API, auth, pagination, filters, billing unit, and redistribution terms against official publisher docs (record a dated note under `.agents/skills/poros-job-provider-integration/references/`).
2. Implement `SearchProvider` in `packages/providers/src/<id>.ts` using `http.ts` and `extract.ts`. Validate options strictly with Zod (`z.strictObject`), never accept embedded API keys, make at most one upstream request per `searchPage`, and advertise only filters whose upstream translation preserves eligible matches.
3. Export the factory and capabilities from `packages/providers/src/index.ts` and register a descriptor in `packages/providers/src/catalog.ts`. The CLI discovers, validates, and reports credential readiness automatically with zero core or CLI branching changes.
4. Add synthetic fixtures and offline contract tests (valid pages, filters, pagination, malformed responses, 401/402/429/302/503, cancellation, secret redaction, and multi-provider deduplication).
