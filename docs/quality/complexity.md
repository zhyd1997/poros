# Static Analysis & Code Complexity

Poros runs repeatable static quality analysis via `pnpm analyze:quality`, powered by [`scripts/analyze-quality.mjs`](../../scripts/analyze-quality.mjs), `oxc-parser`, and [`.oxlintrc.quality.json`](../../.oxlintrc.quality.json).

## Metrics Measured

Across all 10 production `src/` directories (excluding generated `worker-configuration.d.ts` and Starter Kit workspaces):

- **Cyclomatic Complexity** (target ≤ 15)
- **Cognitive Complexity** (Sonar-style nesting-weighted AST metric, target ≤ 15)
- **Function Length** (target ≤ 80 lines)
- **File Length** (target ≤ 400 lines)
- **Nested Control Flow Depth** (target ≤ 4) & **Parameter Count** (target ≤ 5)
- **Module Coupling (fan-in / fan-out)** & **Runtime Circular Dependencies** (enforced `0`; type-only cycles are tracked separately)
- **Unused Internal Exports** (respecting package entrypoints and re-export barrels)
- **Code Duplication** (normalized ≥ 12-line block fingerprinting)

Declarative files (`schemas.ts`, `openapi.ts`, `styles.ts`, `catalog.ts`, `profiles.ts`, `request.ts`, `result.ts`) are classified separately so Zod schema definitions and static mappings are not misreported as algorithmic complexity bugs.

## Usage

```bash
# Run quality report and enforce strict gates
pnpm analyze:quality

# Emit machine-readable JSON
node scripts/analyze-quality.mjs --json
```

## Enforced Quality Gates

`pnpm analyze:quality` fails CI if any of the following occur:

1. **Runtime circular dependencies > 0** anywhere in Poros production `src/`.
2. **Oxlint quality/security errors > 0** (`import/no-cycle`, `no-eval`, `no-implied-eval`, `no-new-func`, `no-script-url`).
3. Any refactored core module under `packages/core/src/{engine,scheduler,processing,verification,expansion}/` exceeds:
   - File length > 400 lines
   - Function length > 80 lines
   - Cyclomatic complexity > 15
   - Cognitive complexity > 15

## Remaining Known Technical Debt (Outside v0.5.0 Refactoring Scope)

The analyzer identifies complexity hotspots in other workspaces that were intentionally not rewritten in `v0.5.0` to keep risk bounded:

| File & Function | Lines | Cyclomatic | Cognitive | Notes |
|---|---:|---:|---:|---|
| `packages/agent-runtime/src/runtime.ts` (`validateRequest`, `search`, `listProviders`) | 833 / 461 / 399 | 125 / 81 / 50 | 178 / 120 / 118 | Candidate for future runtime decomposition. |
| `packages/providers/src/web-discovery.ts` (`classifyCandidate`) | 559 | 118 | 119 | Heuristic classification ruleset; decompose into rule tables in a future pass. |
| `apps/gateway/src/routes/execute.ts` (handler) | 781 | 75 | 101 | Provider dispatch, quota reservation, and response normalization in one handler. |
| `packages/core/src/geography.ts` (`reconcileGeoEligibility`) | 267 | 49 | 73 | Geographic alias & exclusion reconciliation; well-tested, untouched in v0.5.0. |
| `packages/providers/src/headcount-labs.ts` / `jobpostings.ts` / `jobo.ts` (`searchPage`) | 207–222 | 68–70 | 84–105 | Provider payload mappers with many optional field branches. |
| `apps/mcp-worker/src/oauth.ts` (OAuth route registration) | 260 | 52 | 82 | OAuth consent/token/revocation route wiring; kept intact to avoid auth protocol churn. |
