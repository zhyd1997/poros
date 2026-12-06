# Poros roadmap

## Phase 1 — Completed (`v0.1.0`)

- **Core engine (`@workspace/core`)**: Bounded abort-aware FIFO concurrency, per-provider and total execution budgets, retries with `Retry-After` and configurable jitter, dispatched timeout request/cost accounting, cross-ATS canonical URL deduplication with conflict evidence preservation, epistemic `fieldStates` (`confirmed`, `inferred`, `unknown`, `conflicting`), configurable `strict` / `include` unknown-eligibility filtering with `matchStatus`, and deterministic weighted explainable ranking.
- **Provider ecosystem (`@workspace/providers`)**: Extensible `builtInProviders` catalog with 10 offline-contract-verified adapters (`exa`, `firecrawl`, `greenhouse`, `headcount-labs`, `jobo`, `jobpostings`, `jobspipe`, `mock`, `serpapi`, `theirstack`), conservative evidence-backed signal extraction, fixed HTTPS origins, redirect rejection, 4 MiB response caps, secret redaction, and explicit opt-in live verification scripts. HiringCafe is documented as blocked due to lack of a standalone commercial REST API and restrictive personal-use terms.
- **Optional LLM layer (`@workspace/llm`)**: Deterministic `mock` expander plus a vendor-neutral `openai-compatible` HTTPS adapter with runtime credential resolution, bounded JSON schema validation, token/cost reporting, and safe fallback.
- **Standalone CLI (`poros-cli`)**: Catalog-driven provider discovery and readiness reporting, `version` command, offline config validation, search filter flags (`--remote`, `--since`, `--location`, `--employment-type`, `--visa-sponsorship`, `--include-unknown`, `--limit`), predictable exit codes, versioned JSON stdout, stderr diagnostics, and SIGINT cancellation.
- **Offline CI (`.github/workflows/ci.yml`)**: Frozen-lockfile install, build, typecheck, lint, unit/contract/subprocess tests, and offline E2E CLI smoke checks with zero paid requests.

## Phase 1.1 — Completed (`v0.1.1`)

- **Expanded Web Discovery (`exa`, `firecrawl`)**: Configurable search scopes (`ats`, `career-sites`, `job-boards`, `community`, `open-source`, `web`, `custom`), predictable domain precedence, verified Firecrawl `/v2/search` request contract (`site:`/`-site:`, `tbs`, `scrapeOptions`), single-request scope execution, and deterministic LLM-free candidate classification across 9 opportunity/non-opportunity categories.
- **Core Filtering, Ranking & Candidate Budgets**: Unified 6-state filter evaluation with backward-compatible `"strict"`, new `"confirmed-only"`, and inclusive `"include"` policies; capability-aware filter pushdown (`planFilterPushdown`); deterministic default ranking with numerically stable weight scaling; decoupled `maxResults`, `providerPageSize`, `maxCandidates`, and per-provider fair candidate limits (`stopReason: "candidate-limit"`).
- **Evidence-Aware Merging, Temporal Precision & Geography**: Field-specific merge policies (skills union, richest excerpt, chronological `updatedAt`, date-only vs exact `publishedAt` precision reconciliation, location alias/specificity reconciliation, confirmed-over-inferred conflict preservation), independent source corroboration, bounded temporal intervals for exact/date-only/relative dates, conservative geographic eligibility with explicit exclusions, technical-symbol-aware keyword matching on bounded internal searchable content, modular extraction (`packages/providers/src/extraction/`), execution resource bounds, `"skipped"`/`"unauthorized"` provider statuses, and host-side Gateway policy abstractions (`HOSTED_EXECUTION_BOUNDS`, `OpenAICompatibleHostPolicy`).

## Phase 1.2 — Completed (`v0.1.2`)

- **Core correctness & edge-case stabilization**: Hardened geographic eligibility merging and exclusion precedence, temporal window reconciliation (exact vs date-only vs relative intervals and timezone-spanning envelopes), bounded internal searchable content merging (`32 KiB` cap) without public envelope bloat or secret leaks, additive `augment` vs `replace` ranking composition, and offline regression coverage across Core, providers, LLM, and CLI.

## Phase 1.3 — Completed (`v0.1.3`)

- **Scope-aware search execution (`exa`, `firecrawl`, `@workspace/core`, `poros-cli`)**: Introduced generic optional provider-side execution planning (`SearchProvider.planExecution`, `ProviderExecutionUnit`, `validateProviderExecutionPlan`) in Core without hardcoding provider IDs or web discovery terminology. Added configurable `scopeStrategy: "combined" | "per-scope"` (default `"combined"`) for Exa and Firecrawl with independent scope domain rules, concise deterministic query shaping, Firecrawl exclusion reservation within the 500-char query cap, equivalent plan deduplication, round-robin priority-tier scheduling (original query across scopes before LLM-expanded variants; fair retry and continuation re-queueing), bounded per-scope candidate pool allocation with unused-capacity redistribution, scope-level vs provider-wide terminal failure handling, additive `ScopeExecution` metadata and scope provenance, and scope-aware CLI diagnostics.

## Current known limits

- **Live verification**: All 10 adapters are offline contract verified against official documentation and synthetic fixtures. Live smoke tests require explicit opt-in runs with user-supplied credentials or board tokens (and commercial/redistribution terms verification before hosted deployment). Offline mocked scenarios verify planned multi-scope coverage and budget enforcement; real-world recall improvements require live evaluation. [Live verification commands](providers.md)
- **Per-scope request budgets**: `scopeStrategy: "per-scope"` remains strictly bounded by configured `requestBudget` (default `3`), `providerBudgets`, and `totalRequestBudget`. Running all 5–7 scopes requires explicitly configuring a matching provider/total request budget; otherwise remaining scopes are deterministically skipped with `stopReason: "budget"`. Adaptive LLM-driven scope selection remains deferred.
- **Heuristic text extraction**: When an upstream API omits structured fields, Poros extracts conservative `"inferred"` signals with verbatim evidence and never upgrades inferred facts to `"confirmed"` or guesses missing values. Working-hour overlap is preserved as structured text rather than evaluated against a full calendar/DST schedule solver.
- **Process-local budgets**: Concurrency, deadlines, and per-provider/total request budgets apply to one search execution inside a single Node.js process.
- **Blocked provider**: HiringCafe remains disabled until a supported programmatic API and written commercial redistribution rights exist.

## Phase 2 — Trusted Gateway (Planned)

1. Expose an authenticated search API accepting validated `SearchRequest` input while keeping provider selection, upstream origins, runtime credential resolution, and execution budgets strictly server-side.
2. Reuse `@workspace/core`, `@workspace/providers`, and `@workspace/llm` directly inside the Gateway without changing adapter contracts.
3. Add cross-caller rate limiting, shared quotas, audit logging, and tenant isolation before enabling hosted traffic. Verify provider terms, attribution, and retention obligations (e.g. Headcount Labs ODbL/DbCL, employer copyright) for the hosted display model.
4. Test the security boundary across concurrent callers with exhausted budgets, cancelled requests, and sentinel credentials to guarantee zero cross-tenant or credential leakage.

## Phase 3+ — Ecosystem & Product Surfaces (Planned)

- MCP server and external agent clients targeting the trusted Gateway.
- Optional database-backed search history, saved profiles, web search UI, and hosted quotas/billing.
