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
3. Any non-declarative algorithmic module that is not listed in [`scripts/quality-ratchets.json`](../../scripts/quality-ratchets.json) exceeds:
   - File length > 400 lines
   - Function length > 80 lines
   - Cyclomatic complexity > 15
   - Cognitive complexity > 15
   - Nesting depth > 4
   - Parameter count > 5
4. Any ratcheted legacy hotspot exceeds its measured `v0.5.3` file length, cyclomatic complexity, cognitive complexity, function length, nesting depth, or parameter count.

Repository-wide measurements, including maximum complexity, duplicate blocks, and unused internal exports, remain reported even when a remaining hotspot is ratcheted rather than fully reduced to the strict new-code budget.

## Remaining Known Technical Debt

The analyzer still reports complexity above the strict new-code budget in ratcheted modules. The current repository maxima are:

| File & Function | Lines | Cyclomatic | Cognitive | Notes |
|---|---:|---:|---:|---|
| `packages/agent-runtime/src/provider-catalog.ts` (`buildGatewayProviderCatalog`) | 154 | 28 | 50 | Gateway catalog construction after runtime planning split. |
| `packages/agent-runtime/src/search-planning.ts` (`inspectGatewayCapabilities`) | 210 | 35 | 49 | Capability inspection and hosted bound intersection. |
| `packages/agent-runtime/src/projection.ts` (`projectToCompactItem`) | 99 | 37 | 48 | Compact projection field mapping. |
| `packages/agent-runtime/src/request-validation.ts` (`validateAgentRequest`) | 309 | 35 | 40 | Validation orchestration; still the largest algorithmic function. |
| `packages/core/src/keywords.ts` (`mergeSearchableContents`) | 100 | 29 | 40 | Searchable-content merge outside the decomposed geography/temporal modules. |

See [v0.5.3 quality report](v0.5.3-quality-report.md) for before-and-after measurements and follow-up recommendations.
