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

## Enforced Quality Gates (`v0.5.3`)

`pnpm analyze:quality` fails CI if any of the following occur:

1. **Runtime circular dependencies > 0** anywhere in Poros production `src/`.
2. **Oxlint quality/security errors > 0** (`import/no-cycle`, `no-eval`, `no-implied-eval`, `no-new-func`, `no-script-url`).
3. **Repository ceilings (`REPO_CEILINGS`)** exceeded:
   - Oxlint quality warnings > `80` (measured: `37`)
   - Duplicate blocks (≥12 lines) > `15` (measured: `4`)
   - Unused internal exports > `10` (measured: `4`, all confirmed false positives)
   - Maximum cyclomatic complexity > `30` (measured: `29`)
   - Maximum cognitive complexity > `40` (measured: `24`)
   - Largest algorithmic function > `150` lines (measured: `116`)
   - Largest algorithmic file > `400` lines (measured: `398`)
4. **Refactored core modules** (`packages/core/src/{engine,scheduler,processing,verification,expansion}/`) strictly enforce file ≤ 400 lines, function ≤ 80 lines, cyclomatic ≤ 15, cognitive ≤ 15.
5. **Repo-wide non-declarative production `src/` checks** enforce `15 / 15 / 80 / 400 / 4 / 5` (cyclomatic, cognitive, function lines, file lines, nesting depth, parameters), with 23 explicitly measured `LEGACY_FUNCTION_RATCHETS` entries preventing regressions on remaining slightly-over-target functions.

## Measured Status & Ratcheted Functions (`v0.5.3`)

All 10 baseline (`v0.5.2`) complexity hotspots were decomposed in `v0.5.3` across `205` analyzed production files and `1,608` functions:

| Metric                           |                          v0.5.2 Baseline |                                                               v0.5.3 Measured |     Gate |
| -------------------------------- | ---------------------------------------: | ----------------------------------------------------------------------------: | -------: |
| Runtime circular dependencies    |                                        0 |                                                                             0 |        0 |
| Type-only cycles (informational) |                                        2 |                                                                             6 |        — |
| Oxlint quality errors / warnings |                                  0 / 196 |                                                                        0 / 37 | 0 / ≤ 80 |
| Duplicate blocks (≥12 lines)     |                                       29 |                                                                             4 |     ≤ 15 |
| Unused internal exports          |                                       45 |                                                          4 (0 confirmed dead) |     ≤ 10 |
| Max cyclomatic complexity        |       125 (`runtime.ts#validateRequest`) |                      29 (`apps/mcp-worker/src/config.ts#loadMcpWorkerConfig`) |     ≤ 30 |
| Max cognitive complexity         |       178 (`runtime.ts#validateRequest`) | 24 (`gateway-planner.ts#checkGatewayLimits`, `config.ts#loadMcpWorkerConfig`) |     ≤ 40 |
| Largest algorithmic function     | 833 lines (`runtime.ts#validateRequest`) |                                 116 lines (`search-plan.ts#createSearchPlan`) |    ≤ 150 |
| Largest algorithmic file         |               2,467 lines (`runtime.ts`) |                                 398 lines (`agent-runtime/src/projection.ts`) |    ≤ 400 |

Top remaining ratcheted functions in `LEGACY_FUNCTION_RATCHETS` (23 total; see [`v0.5.3-quality-report.md`](v0.5.3-quality-report.md) for the complete list):

| File & Function                                                           | Lines | Cyclomatic | Cognitive | Depth | Params |
| ------------------------------------------------------------------------- | ----: | ---------: | --------: | ----: | -----: |
| `apps/mcp-worker/src/config.ts#loadMcpWorkerConfig`                       |    93 |         29 |        24 |     2 |      1 |
| `packages/agent-runtime/src/gateway-planner.ts#checkGatewayLimits`        |    67 |         16 |        24 |     4 |      2 |
| `packages/agent-runtime/src/config.ts#resolveExecutionConfig`             |    75 |         20 |        22 |     2 |      1 |
| `packages/agent-runtime/src/catalog-builder.ts#buildGatewayProviderEntry` |    69 |         17 |        21 |     2 |      3 |
| `apps/gateway/src/routes/capabilities.ts#handleCapabilitiesGet`           |   101 |         18 |        20 |     3 |      1 |
| `packages/agent-runtime/src/search-plan.ts#createSearchPlan`              |   116 |          8 |         7 |     1 |      1 |
