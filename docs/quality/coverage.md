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

## Measured Baseline & Enforced Gates (`v0.5.0`)

Thresholds live in [`scripts/coverage-thresholds.json`](../../scripts/coverage-thresholds.json). Initial enforced gates are calibrated against actual measured baselines to prevent regressions while working toward the long-term targets (85% line, 80% branch, 85% function, 85% statement).

| Workspace | Measured Lines | Measured Branches | Measured Functions | Measured Statements | Enforced Gate (L/B/F/S) |
|---|---:|---:|---:|---:|---|
| `@workspace/core` | 93.27% | 86.73% | 95.91% | N/A | 88 / 80 / 90 / — |
| `@workspace/providers` | 89.70% | 74.20% | 82.35% | N/A | 85 / 70 / 80 / — |
| `@workspace/llm` | 77.13% | 79.33% | 75.00% | N/A | 75 / 75 / 70 / — |
| `@workspace/gateway-contracts` | 97.56% | 88.89% | 96.77% | N/A | 92 / 85 / 92 / — |
| `@workspace/gateway-client` | 85.26% | 74.02% | 86.67% | N/A | 82 / 70 / 82 / — |
| `@workspace/agent-runtime` | 83.21% | 72.62% | 88.79% | N/A | 80 / 70 / 85 / — |
| `poros-cli` | 93.52% | 52.94% | 87.10% | N/A | 88 / 50 / 82 / — |
| `poros-mcp` | 88.52% | 70.20% | 82.50% | N/A | 85 / 65 / 80 / — |
| `@workspace/gateway` | 88.35% | 76.00% | 94.17% | 87.48% | 85 / 72 / 88 / 85 |
| `@workspace/mcp-worker` | 87.25% | 77.79% | 87.50% | 86.22% | 84 / 74 / 85 / 83 |
| **Total (10 workspaces)** | **89.22%** | **78.52%** | **90.65%** | **86.80%** (Workers) | — |

### High-Risk Module Gates

Stricter gates are enforced on security- and correctness-critical modules:

- **Core Engine & Scheduler** (`dist/engine.js`, `dist/engine/`, `dist/scheduler/`): Lines ≥ 88%, Branches ≥ 82%, Functions ≥ 90%.
- **Gateway Auth & Authorization** (`src/auth/`, `src/middleware/auth.ts`): Lines ≥ 88%, Branches ≥ 80%, Functions ≥ 95%, Statements ≥ 87%.
- **Gateway Rate Limit & Quota** (`src/middleware/rate-limit.ts`, `src/quota/`): Lines ≥ 90%, Branches ≥ 75%, Functions ≥ 95%, Statements ≥ 90%.
- **MCP Worker Auth, OAuth & Security Middleware** (`src/auth.ts`, `src/oauth*.ts`, `src/middleware/security.ts`): Lines ≥ 85%, Branches ≥ 75%, Functions ≥ 88%, Statements ≥ 84%.

## Policy

- Never exclude real production source files solely to pass a threshold.
- Never write assertion-free tests or mock out core behavior to inflate percentages.
- Report unsupported metrics honestly (`N/A` for statement coverage on Node V8 LCOV).
