# Poros v0.5.0 Release Report

**Engineering Quality & Maintainability Release**

- **Base commit (Before baseline):** `d0d56716079650c50d51e0cfb6d0c9391fb8a02a` (`v0.4.2`)
- **Application version:** `0.5.0` (root + all 10 Poros production packages)
- **Gateway contract version:** `1.2.0` (unchanged)
- **Result schema version:** `schemaVersion: 1` (unchanged)
- **Starter Kit packages (`apps/web`, `packages/db`, `packages/ui`, `packages/typescript-config`):** `0.7.1` (out of scope, untouched)

This release focuses strictly on code quality, maintainability, correctness, security automation, and concurrency verification. No new search providers, user-facing features, ranking weight changes, or database/infrastructure additions are included. Production deployment is **not** performed automatically from this tree.

---

## Before vs After Engineering Metrics

All metrics below were directly measured on the base commit (`d0d5671`) and the completed `v0.5.0` tree using `pnpm test:coverage`, `pnpm analyze:quality`, `pnpm security:scan`, and the workspace test runners.

| Metric | Before (`d0d5671`) | After (`v0.5.0`) | Change |
| --- | --- | --- | --- |
| Core engine file size (`engine.ts`) | 1,755 lines | 14 lines barrel (`search-engine.ts`: 304 lines; 13 modular files, max 388 lines) | -99.2% facade / -82.7% orchestrator |
| Core processing file size (`processing.ts`) | 1,625 lines | 12 lines barrel (12 modular files, max 384 lines) | -99.3% facade / -76.4% max file |
| Largest function (refactored core engine & processing) | 586 lines (`collectPlanned`) | ≤ 80 lines across all 27 refactored files | -86.3%+ |
| Largest function (`@workspace/core` overall) | 586 lines (`collectPlanned`) | 267 lines (`reconcileGeoEligibility` in untouched `geography.ts`) | -54.4% |
| Largest function (all 10 Poros workspaces) | 833 lines (`runtime.ts:validateRequest`) | 833 lines (`runtime.ts:validateRequest`, untouched) | 0 |
| Max cyclomatic complexity (refactored core modules) | 74 (`collectPlanned`) | ≤ 15 across all 27 refactored files | -79.7%+ |
| Max cyclomatic complexity (`@workspace/core` overall) | 74 (`collectPlanned`) | 49 (`geography.ts:reconcileGeoEligibility`) | -33.8% |
| Max cyclomatic complexity (all 10 Poros workspaces) | 125 (`runtime.ts:validateRequest`) | 125 (`runtime.ts:validateRequest`) | 0 |
| Max cognitive complexity (refactored core modules) | 157 (`collectPlanned`) | ≤ 15 across all 27 refactored files | -90.4%+ |
| Max cognitive complexity (`@workspace/core` overall) | 157 (`collectPlanned`) | 73 (`geography.ts:reconcileGeoEligibility`) | -53.5% |
| Max cognitive complexity (all 10 Poros workspaces) | 178 (`runtime.ts:validateRequest`) | 178 (`runtime.ts:validateRequest`) | 0 |
| Line coverage (all 10 Poros workspaces) | 88.59% (16,493 / 18,618) | 89.31% (17,039 / 19,079) | +0.72 pp |
| Branch coverage (all 10 Poros workspaces) | 77.44% (4,777 / 6,169) | 78.62% (4,965 / 6,315) | +1.18 pp |
| Function coverage (all 10 Poros workspaces) | 90.02% (920 / 1,022) | 90.66% (1,038 / 1,145) | +0.64 pp |
| Statement coverage (Workers Vitest / Istanbul) | 86.49% (1,428 / 1,651) | 86.80% (1,433 / 1,651) | +0.31 pp |
| Statement coverage (8 Node V8 LCOV workspaces) | Unsupported (Node V8 LCOV) | Unsupported (Node V8 LCOV) | — |
| `@workspace/core` line / branch / function coverage | 91.07% / 84.15% / 96.21% | 93.22% / 86.83% / 95.92% | +2.15 / +2.68 / -0.29 pp |
| Total automated tests (all 10 workspaces) | 265 | 293 | +28 (+10.6%) |
| Property-based tests (`fast-check`) | 0 | 11 | +11 |
| Runtime circular dependencies | 0 (1 type-only cycle) | 0 (2 type-only cycles) | 0 runtime cycles |
| Oxlint quality warnings / duplicate blocks (≥12 lines) | 219 / 36 | 190 / 31 | -29 / -5 |
| Known security findings (Poros prod deps / secrets / static) | Not Measured | 0 prod Poros advisories / 0 secrets / 0 static errors | Gate established |

> Note: `pnpm audit --prod` reports 3 high-severity transitive advisories exclusively inside the untouched Starter Kit workspace `apps/web` (`ws` ×2 via `@supabase/realtime-js`, `source-map-js` via `next`), plus 1 critical and 19 high transitive dev-only advisories. Poros production workspaces (`packages/core`, `packages/providers`, `packages/llm`, `packages/gateway-contracts`, `packages/gateway-client`, `packages/agent-runtime`, `apps/cli`, `apps/mcp`, `apps/gateway`, `apps/mcp-worker`) have **0** critical/high production advisories. All findings are transparently reported by `pnpm security:scan` without hiding advisories.

---

## Updated Core Architecture & Module Dependency Changes

### Engine & Scheduler (`packages/core/src/`)

`packages/core/src/engine.ts` was reduced from 1,755 lines to a 14-line compatibility barrel re-exporting from modular directories:

```text
packages/core/src/
├── engine.ts                         # 14 lines — backward-compatible re-export barrel
├── engine/
│   ├── search-engine.ts              # 304 lines — lightweight SearchEngine orchestrator
│   ├── search-context.ts             # 125 lines — deadline, abort, shared budgets, telemetry
│   └── search-clock.ts               #  53 lines — injectable clock & timer abstraction
├── scheduler/
│   ├── concurrency-limiter.ts        #  44 lines — abort-aware FIFO concurrency queue
│   ├── retry-policy.ts               #  80 lines — exponential backoff, jitter, Retry-After, deadline check
│   ├── page-attempt.ts               # 259 lines — shared single-page execution, timeout, cursor & usage accounting
│   ├── provider-collector.ts         # 274 lines — standard paginated provider collection loop
│   ├── planned-scopes.ts             # 301 lines — scope planning, unit capping, fair round-robin queueing
│   ├── execution-summary.ts          # 154 lines — deterministic ProviderExecution & ScopeExecution assembly
│   └── planned-collector.ts          # 355 lines — multi-scope planned provider collection loop
├── verification/
│   ├── types.ts                      #  49 lines — publication verifier contracts & defaults
│   └── publication.ts                # 388 lines — bounded SSRF-hardened publication-window verification
└── expansion/
    └── query-expansion.ts            #  86 lines — bounded single-pass optional LLM query expansion
```

### Search Result Processing (`packages/core/src/processing/`)

`packages/core/src/processing.ts` was reduced from 1,625 lines to a 12-line compatibility barrel:

```text
packages/core/src/
├── processing.ts                     # 12 lines — backward-compatible re-export barrel
└── processing/
    ├── shared.ts                     # 110 lines — normalization helpers & text tokenization utilities
    ├── canonical-url.ts              # 171 lines — cross-ATS canonical URL normalization & tracking-param stripping
    ├── identity.ts                   #  67 lines — stable opportunity identity & deduplication key resolution
    ├── compatibility.ts              # 170 lines — duplicate group compatibility checks
    ├── evidence.ts                   #  66 lines — provenance & source-evidence preservation and merging
    ├── field-reconcilers.ts          # 196 lines — field-specific scalar/salary/location/temporal reconcilers
    ├── reconciliation.ts             # 343 lines — full opportunity merge coordination
    ├── deduplication.ts              #  63 lines — cross-provider duplicate clustering
    ├── filtering.ts                  # 272 lines — unified 6-state eligibility & keyword filter evaluation
    ├── ranking-criteria.ts           # 180 lines — individual deterministic ranking signal evaluators & weightedAverage
    ├── ranking.ts                    # 384 lines — augment/replace composition & stable tie-breaking
    └── pipeline.ts                   #  60 lines — end-to-end dedup → filter → rank pipeline orchestration
```

### Module Dependency Guarantees

- All 52 runtime exports of `@workspace/core` remain identical (verified by snapshot test in `packages/core/test/characterization-engine.test.mjs`).
- Runtime circular dependencies remain **0** across all 134 analyzed source files.
- `@workspace/core` remains strictly independent of provider implementations, HTTP transports, credentials, CLI, MCP, Gateway, and Starter Kit packages.

---

## Key Refactoring Decisions & Bugs Fixed

1. **Shared single-page attempt kernel (`scheduler/page-attempt.ts`)**: Extracted the duplicated per-attempt execution, timeout racing, cursor validation, retry classification, and usage accounting logic shared between standard (`provider-collector.ts`) and planned (`planned-collector.ts`) collection paths after proving behavioral equivalence via characterization tests.
2. **Characterization tests before refactoring**: Added 10 targeted characterization tests (`characterization-engine.test.mjs`, `characterization-processing.test.mjs`) locking down all 52 exports, deadline/cancellation stop reasons, retry backoff + `Retry-After`, candidate caps, repeated cursors, multi-scope fairness, canonical URLs, epistemic field states, and tie-breaking before moving any code.
3. **Edge-case bugs uncovered and fixed via `fast-check` property-based tests**:
   - `packages/core/src/processing/compatibility.ts`: Prevented non-idempotent second-pass merging when `fieldStates.locations === "conflicting"`.
   - `packages/core/src/temporal.ts`: Normalized `-0` to `0` in `parseTimeZoneOffsetMinutes("-00:00")`.
   - `packages/core/src/temporal.ts`: Guarded `resolveJobPublicationWindow` with `isValidIsoCalendarDate` and `Number.isFinite(Date.parse(...))` so impossible calendar dates (e.g. `2025-02-29T12:00:00Z`) fall back safely to `unknown`.

---

## Quality Gates, Security Scanning & Load Testing Results

### 1. Coverage Gates (`pnpm test:coverage`)
- Node 22 native `--experimental-test-coverage` (LCOV) across the 8 Node Test Runner workspaces (including CLI subprocess coverage).
- `@vitest/coverage-istanbul` inside `@cloudflare/vitest-pool-workers` for `apps/gateway` and `apps/mcp-worker`.
- Enforces both per-workspace calibrated baselines and stricter high-risk module gates (Core Engine & Scheduler, Gateway Auth & Authorization, Gateway Rate Limit & Quota, MCP Worker Auth/OAuth/Security). See [docs/quality/coverage.md](quality/coverage.md).

### 2. Static Complexity & Structural Analysis (`pnpm analyze:quality`)
- Uses `oxc-parser` AST traversal + `.oxlintrc.quality.json` to compute cyclomatic complexity, cognitive complexity, nesting depth, function/file length, duplicate code blocks, unused internal exports, and import-graph cycle detection.
- Enforces `0` runtime circular dependencies, `0` Oxlint quality/security errors, and strict budgets (file ≤ 400 lines, function ≤ 80 lines, cyclomatic ≤ 15, cognitive ≤ 15) on all refactored core modules. See [docs/quality/complexity.md](quality/complexity.md).

### 3. Security Quality Gates (`pnpm security:scan` + CI)
- **Dependency scanning**: `pnpm audit` split by production vs development scope and Poros vs untouched Starter Kit (`apps/web`), plus `.github/dependabot.yml` and PR `actions/dependency-review-action@v4`.
- **Static security analysis**: Oxlint security rules across all 134 `src/` files + `.github/workflows/codeql.yml` (CodeQL `javascript-typescript`, `security-extended`).
- **Secret scanning**: Entropy and known-token-pattern scanner across 914 tracked/source files (0 findings).
- **Security regression tests**: Added 3 Gateway (`apps/gateway/test/security-regression.test.ts`) and 4 MCP Worker (`apps/mcp-worker/test/security-regression.test.ts`) security regression suites covering expired/revoked tokens, invalid delegations, method/path/body tamper rejection, oversized payloads, redirect/Origin validation, scope enforcement, and credential isolation.
- **Disclaimer**: Automated checks are not an independent third-party security audit. See [docs/quality/security-scanning.md](quality/security-scanning.md).

### 4. Concurrent Load Testing (`pnpm test:load`)
- Executed all 14 zero-cost synthetic/mock scenarios (0 paid upstream API calls) across Core Engine, local Gateway Worker (`wrangler` / `workerd`), and local MCP Worker (Hybrid mode with OAuth validation).
- **Core Smoke → Stress (1, 5, 10, 25, 50, 100 concurrent)**: 100% success, Stress 100 reached 510.97 RPS (p50 105.53 ms, p95 173.33 ms, p99 177.70 ms, peak RSS 70.4 MB, 0 leaks).
- **Multi-provider mixed latency (25), failure/timeout isolation (10), budget exhaustion (25), cancellation (25), large responses (10×100)**: 100% assertion pass rate, zero budget breaches, zero hangs.
- **Gateway same-principal quota (20 concurrent, quota=12)**: Exactly 12 allowed (`200`) and 8 rejected (`429`) — **100% quota accuracy**.
- **Gateway multi-principal isolation (30 concurrent: Alpha quota=5, Beta quota=20)**: Alpha 5/5 allowed + 10/10 rejected; Beta 15/15 allowed + 0 rejected; **0 cross-principal contamination**.
- **MCP Worker Hybrid concurrent search & OAuth validation (20 concurrent)**: 10 valid requests succeeded (`200`), 10 invalid OAuth tokens rejected (`401`), 0 leaks.
- **Disclaimer**: Scenario concurrency levels verify stability, isolation, and quota/budget correctness under local mock load — they do not represent production capacity guarantees. See [docs/quality/load-testing.md](quality/load-testing.md).

---

## Compatibility & End-to-End Verification

| Verification | Command | Status |
| --- | --- | --- |
| Frozen install | `pnpm install --frozen-lockfile` | Passed |
| Workspace builds (10 Poros packages) | `pnpm --filter <pkg> build` | Passed (10/10) |
| Typecheck (10 Poros packages) | `pnpm --filter <pkg> typecheck` | Passed (10/10) |
| Lint (10 Poros packages) | `pnpm --filter <pkg> lint` | Passed (0 warnings, 0 errors) |
| Unit, Contract, Characterization & PBT | `pnpm test:coverage` | Passed (293 tests, all coverage gates passed) |
| Quality & complexity gate | `pnpm analyze:quality` | Passed (0 gate failures) |
| Security scan | `pnpm security:scan` | Passed (0 Poros prod advisories, 0 secrets, 0 static errors) |
| Concurrent load harness | `pnpm test:load` | Passed (14/14 scenarios, 0 paid calls) |
| Gateway Worker dry run | `pnpm --filter @workspace/gateway exec wrangler deploy --dry-run --env production --outdir dist` | Passed |
| MCP Worker dry run | `pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production --outdir dist` | Passed |
| CLI smoke (`0.5.0`) | `node apps/cli/dist/cli.js version` / `providers` / `search --providers mock` | Passed |
| Local stdio MCP smoke | `POROS_EXECUTION_MODE=fixture node apps/mcp/dist/cli.js` | Passed (4 tools, 2 mock opps) |
| Gateway E2E | `pnpm --filter @workspace/gateway test:e2e` | Passed |
| OAuth browser regression (Chrome) | `CHROME_PATH=/usr/bin/google-chrome pnpm --filter @workspace/mcp-worker test:oauth-browser` | Passed |
| Remote MCP E2E (HTTP + Service Binding + OAuth) | `CHROME_PATH=/usr/bin/google-chrome pnpm --filter @workspace/mcp-worker test:e2e` | Passed |
| Offline quality benchmark | `pnpm bench:offline` | Passed (identical precision 0.75, recall 1.0, NDCG 0.9508, dedup P/R 1.0/1.0) |

---

## New `devDependencies` (0 Runtime Dependencies Added)

| Package | Version | Workspace | Justification |
| --- | --- | --- | --- |
| `fast-check` | `4.11.0` | `packages/core` | Deterministic, seed-reproducible property-based testing integrated directly into `node --test`. |
| `@vitest/coverage-istanbul` | `5.1.2` | `apps/gateway`, `apps/mcp-worker` | Transform-time coverage provider compatible with Cloudflare `workerd` (V8 coverage is unsupported in `workerd`). |
| `oxc-parser` | `0.162.0` | root | Fast, spec-compliant TypeScript AST parser for `scripts/analyze-quality.mjs` (TypeScript 7 / `tsgo` does not expose `ts.createSourceFile`). |

---

## CI Changes

- Extended `.github/workflows/ci.yml`:
  - Added `quality-and-security` job running `pnpm analyze:quality`, `pnpm security:scan`, and `actions/dependency-review-action@v4` on pull requests.
  - Upgraded `search-engine`, `gateway`, and `mcp` jobs to enforce per-group coverage gates (`node scripts/coverage.mjs --group search-engine|gateway|mcp`).
  - Preserved frozen-lockfile installs, Lockfile Integrity check, OAuth browser regression tests, Gateway & MCP E2E suites, and Worker dry-runs.
- Added `.github/workflows/codeql.yml` (CodeQL `javascript-typescript`, `security-extended`, push/PR + weekly schedule).
- Added `.github/workflows/load-test.yml` (manual `workflow_dispatch` load test workflow with `smoke` / `full` profile selection and JSON artifact upload).
- Added `.github/dependabot.yml` (grouped weekly npm + GitHub Actions dependency updates).

---

## Known Limitations & Remaining Technical Debt

1. **Starter Kit workspaces excluded by scope**: `apps/web`, `packages/db`, `packages/ui`, and `packages/typescript-config` remain untouched at `0.7.1`; the 3 high production advisories inside `apps/web` (`ws` ×2, `source-map-js`) are isolated to that workspace and explicitly out of scope for `v0.5.0`.
2. **Untouched large functions outside `engine.ts` / `processing.ts`**: `packages/agent-runtime/src/runtime.ts:validateRequest` (833 lines, cyc 125, cog 178), `packages/providers/src/web-discovery.ts:classifyCandidate` (559 lines), and `packages/core/src/geography.ts:reconcileGeoEligibility` (267 lines, cyc 49, cog 73) remain documented as future refactoring candidates in [docs/quality/complexity.md](quality/complexity.md).
3. **Node V8 LCOV statement coverage**: Node.js native LCOV output reports line, branch, and function coverage only (statement coverage is supported on Workers via Istanbul).
4. **Type-only import cycles**: 2 type-only cycles exist in `packages/core/src/` (erased at runtime; 0 runtime circular dependencies).
5. **Local environment Turborepo wrapper note**: On the verification Linux VM, `/opt/nvm/current/bin/pnpm` lacked a `#!` shebang, causing `turbo` sub-process invocation to return `Exec format error (os error 8)`. All 10 Poros workspaces were built, linted, typechecked, and tested directly via `pnpm --filter ...` (matching `.github/workflows/ci.yml`), where GitHub Actions uses standard `pnpm/action-setup`.

---

## Deployment Requirements

- **No new Cloudflare bindings, KV namespaces, Durable Objects, or Secrets Store keys** are introduced in `v0.5.0`.
- Existing Bearer, OAuth 2.1, Hybrid, Service Binding, and HTTPS configurations remain 100% compatible.
- Production deployment remains an explicit operator action (`wrangler deploy --env production` for Gateway, then MCP Worker). Do not auto-deploy from CI.
