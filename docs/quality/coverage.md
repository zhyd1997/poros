# Code Coverage & Quality Gates

Poros measures test coverage across all 10 production workspaces without replacing existing test runners.

## Tooling by Runtime

| Workspace Group | Test Runner | Coverage Provider | Metrics Collected |
|---|---|---|---|
| `@workspace/core`, `@workspace/providers`, `@workspace/llm`, `@workspace/gateway-contracts`, `@workspace/gateway-client`, `@workspace/agent-runtime`, `poros-cli`, `poros-mcp` | Node.js Test Runner (`node --test`) | Node 22 native `--experimental-test-coverage` (`lcov`) | Line, Branch, Function (Statement is `N/A` in Node V8 LCOV) |
| `@workspace/gateway`, `@workspace/mcp-worker` | Vitest + `@cloudflare/vitest-plugin` (`workerd`) | `@vitest/coverage-istanbul` | Line, Branch, Function, Statement |

`poros-cli` subprocess tests (`spawnSync(process.execPath, [bin, ...])`) are automatically captured by Node 22's native V8 coverage propagation.

## Running Coverage Locally

```bash
# Run all 10 workspaces and enforce coverage gates
pnpm test:coverage

# Report only without failing gates
node scripts/coverage.mjs --report-only

# Run a single CI group or workspace
node scripts/coverage.mjs --group search-engine
node scripts/coverage.mjs --group gateway
node scripts/coverage.mjs --group mcp
node scripts/coverage.mjs --workspace @workspace/core
```

Output is printed as a unified summary table and written to `coverage/summary.json`.

## Measured Coverage & Enforced Gates (`v0.5.3`)

Thresholds live in [`scripts/coverage-thresholds.json`](../../scripts/coverage-thresholds.json). Long-term targets remain 85% line, 80% branch, 85% function, and 85% statement. A workspace gate is raised to a long-term target only after that workspace reaches it. Stronger existing floors are preserved. Workspaces still below a long-term target keep a measured regression floor.

| Workspace | Measured Lines | Measured Branches | Measured Functions | Measured Statements | Enforced Gate (L/B/F/S) |
|---|---:|---:|---:|---:|---|
| `@workspace/core` | 93.70% | 87.69% | 96.34% | N/A | 88 / 80 / 90 / — |
| `@workspace/providers` | 93.40% | 78.67% | 86.92% | N/A | 85 / 77 / 85 / — |
| `@workspace/llm` | 98.64% | 93.98% | 83.87% | N/A | 85 / 80 / 82 / — |
| `@workspace/gateway-contracts` | 98.48% | 88.89% | 100.00% | N/A | 92 / 85 / 92 / — |
| `@workspace/gateway-client` | 92.77% | 80.43% | 87.50% | N/A | 85 / 80 / 85 / — |
| `@workspace/agent-runtime` | 88.93% | 76.06% | 92.50% | N/A | 85 / 75 / 85 / — |
| `poros-cli` | 96.17% | 60.64% | 89.74% | N/A | 88 / 60 / 85 / — |
| `poros-mcp` | 93.35% | 83.45% | 95.00% | N/A | 85 / 80 / 85 / — |
| `@workspace/gateway` | 90.31% | 78.85% | 93.28% | 89.49% | 85 / 77 / 88 / 85 |
| `@workspace/mcp-worker` | 91.37% | 81.66% | 91.05% | 89.79% | 85 / 80 / 85 / 85 |
| **Total (10 workspaces)** | **92.78%** | **81.87%** | **92.54%** | **89.67%** (Workers) | — |

### High-Risk Module Gates

Stricter gates are enforced on security- and correctness-critical modules. Patterns follow the decomposed Gateway execute and MCP Worker OAuth modules:

- **Core Engine & Scheduler** (`dist/engine.js`, `dist/engine/`, `dist/scheduler/`): Lines ≥ 88%, Branches ≥ 82%, Functions ≥ 90%.
- **Gateway Auth & Authorization** (`src/auth/`, `src/middleware/auth.ts`, `src/execute/authorize-operation.ts`): Lines ≥ 88%, Branches ≥ 80%, Functions ≥ 95%, Statements ≥ 87%.
- **Gateway Rate Limit & Quota** (`src/middleware/rate-limit.ts`, `src/quota/`, `src/execute/quota.ts`): Lines ≥ 90%, Branches ≥ 75%, Functions ≥ 95%, Statements ≥ 90%.
- **MCP Worker Auth, OAuth & Security Middleware** (`src/auth.ts`, `src/auth-*`, `src/oauth*`, `src/middleware/security.ts`): Lines ≥ 85%, Branches ≥ 75%, Functions ≥ 88%, Statements ≥ 84%.

## Policy

- Never exclude real production source files solely to pass a threshold.
- Never write assertion-free tests or mock out core behavior to inflate percentages.
- Report unsupported metrics honestly (`N/A` for statement coverage on Node V8 LCOV).
