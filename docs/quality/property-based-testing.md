# Property-Based Testing

Poros `v0.5.0` introduces [`fast-check`](https://fast-check.dev/) integrated directly into `@workspace/core`'s existing Node.js Test Runner (`node --test`) — no test framework migration was required.

## Running Property-Based Tests

```bash
# Run only the PBT suites
pnpm --filter @workspace/core test:pbt

# Run all core tests (unit + characterization + PBT)
pnpm --filter @workspace/core test

# Replay a specific seed or increase run count
POROS_PBT_SEED=20260702 POROS_PBT_RUNS=200 pnpm --filter @workspace/core test:pbt

# Run with a fresh random seed
POROS_PBT_SEED=random pnpm --filter @workspace/core test:pbt
```

On any failure, the helper in [`packages/core/test/pbt-helpers.mjs`](../../packages/core/test/pbt-helpers.mjs) prints the exact `seed`, `path`, shrunk `counterexample`, and a ready-to-run `POROS_PBT_SEED=...` replay command.

## Suites & Verified Invariants

All suites run offline with zero network calls, zero paid API credits, and a deterministic virtual `SearchClock` (`createDeterministicClock()`):

1. **Scheduler (`packages/core/test/pbt-scheduler.test.mjs`)**
   - Peak concurrent dispatches never exceed `policy.concurrency`, and zero in-flight tasks leak after completion.
   - Global `totalRequestBudget` and per-provider `requestBudget` are never exceeded across retries, pagination, and planned scopes.
   - Pre-aborted and mid-flight cancelled searches dispatch zero new upstream calls after abort.
   - No upstream call is dispatched at or after the global `deadlineMs`.
   - Repeated pagination cursors always terminate cleanly with `repeated-cursor`.
   - Sibling provider failures/timeouts never discard healthy provider results.
   - Reported `usage.requests` and `attempts` match exact simulated upstream dispatches.
2. **Deduplication & Canonical URL (`packages/core/test/pbt-deduplication.test.mjs`)**
   - `canonicalPostingUrl` is idempotent (`f(f(u)) === f(u)`), strips known tracking parameters (`utm_*`, `fbclid`, `gclid`, `gh_src`, etc.), and preserves functional parameters (`gh_jid`, `jobId`, `dept`, `req`, etc.).
   - `deduplicateJobs` never increases job count (`len <= input`), is idempotent on consistent-requisition records, is deterministic for a fixed input order, and never silently drops original source evidence.
   - Compatible cross-provider duplicates merge; distinct requisitions and incompatible geographic regions stay separate.
3. **Ranking (`packages/core/test/pbt-ranking.test.mjs`)**
   - Ranking scores and contribution scores are always finite numbers in `[0, 1]` with positive finite weights (when present) and no duplicate criteria.
   - Identical inputs + reference timestamp produce identical ranked output.
   - Original `JobOpportunity` input objects are never mutated.
   - Missing, `unknown`, and `conflicting` fields never produce `NaN` or bypass `unknownPolicy`.
   - Equal-score tie-breaking is deterministic regardless of input permutation.
4. **Temporal Logic (`packages/core/test/pbt-temporal.test.mjs`)**
   - Calendar validation (`isValidIsoCalendarDate`, `createDateOnlyPublicationWindow`) accurately handles leap years (e.g. `2024-02-29` valid, `2025-02-29` invalid) and month boundaries.
   - `parseTimeZoneOffsetMinutes` handles valid Earth UTC offsets (`[-12:00, +14:00]`), avoids `-0`, and rejects out-of-range offsets.
   - Exact publication window boundary classification (`verified-in-window` / `verified-outside-window`) and unknown timestamp classification are sound.
   - Relative date windows (`deriveRelativeTemporalWindow`) and conflicting temporal evidence (`reconcilePublicationTemporal`) never fabricate confirmed certainty or throw on invalid dates.

## Real Findings Discovered During PBT Introduction

1. **Conflicting-location deduplication idempotence (fixed in `packages/core/src/processing/compatibility.ts`)**: When a merged job had conflicting locations cleared to `null` (`fieldStates.locations = "conflicting"`), a second pass of `deduplicateJobs` previously treated `locations: null` as compatible with another job's non-empty locations. Fixed by treating conflicting location state as incompatible with non-empty/conflicting locations across distinct provider postings.
2. **Negative zero timezone offset (fixed in `packages/core/src/temporal.ts`)**: `parseTimeZoneOffsetMinutes("-00:00")` previously returned `-0`; normalized to `0`.
3. **Invalid calendar date in `resolveJobPublicationWindow` (fixed in `packages/core/src/temporal.ts`)**: Invalid ISO calendar dates such as `"2025-02-29T12:00:00Z"` previously bypassed `isValidIsoCalendarDate` and rolled over via `Date.parse`. Now guarded so invalid dates safely fall back to `unknown`.
4. **Documented non-transitivity boundary**: If a single provider emits two contradictory records with the *exact same* `(provider, postingId)` but *different* titles alongside a third cross-provider record sharing the canonical URL and one of the titles, `compatible()` is intentionally order-sensitive on pass 1 vs pass 2 because merged sources carry the shared `(provider, postingId)`. Existing single-pass deduplication semantics were preserved without redesigning the clustering algorithm.
