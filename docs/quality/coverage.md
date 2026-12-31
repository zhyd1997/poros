# Code Coverage & Quality Gates

Poros measures test coverage across all 12 production workspaces without replacing existing test runners.

## Tooling by Runtime

| Workspace Group                                                                                                                                                                | Test Runner                                      | Coverage Provider                                      | Metrics Collected                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------- |
| `@workspace/core`, `@workspace/providers`, `@workspace/llm`, `@workspace/logger`, `@workspace/gateway-contracts`, `@workspace/gateway-client`, `@workspace/agent-runtime`, `@workspace/mcp-server`, `poros-cli`, `poros-mcp` | Node.js Test Runner (`node --test`)              | Node 22 native `--experimental-test-coverage` (`lcov`) | Line, Branch, Function (Statement is `N/A` in Node V8 LCOV) |
| `@workspace/gateway`, `@workspace/mcp-worker`                                                                                                                                  | Vitest + `@cloudflare/vitest-plugin` (`workerd`) | `@vitest/coverage-istanbul`                            | Line, Branch, Function, Statement                           |

`poros-cli` subprocess tests (`spawnSync(process.execPath, [bin, ...])`) are automatically captured by Node 22's native V8 coverage propagation.

## Running Coverage Locally

```bash
# Run all 12 workspaces and enforce coverage gates
pnpm test:coverage

# Report only without failing gates
node scripts/coverage.mjs --report-only

# Run a single CI group or workspace
node scripts/coverage.mjs --group search-engine
node scripts/coverage.mjs --group gateway
node scripts/coverage.mjs --group mcp
node scripts/coverage.mjs --workspace @workspace/core
```

Output is printed as a unified summary table and written to `coverage/summary.json`, or `coverage/summary-<group>.json` when `--group` is set. CI uploads those reports as group-specific artifacts and fails if the threshold file is missing, malformed, or if a selected workspace produces empty or invalid coverage.

## Measured Coverage & Enforced Gates (`v0.5.3`)

Thresholds live in [`scripts/coverage-thresholds.json`](../../scripts/coverage-thresholds.json). Existing ratified thresholds are preserved without excluding any source files. `@workspace/mcp-server` owns shared MCP formatting and server branches and reuses the previous `poros-mcp` gates (`85 / 72 / 85`). `poros-mcp` now measures the local stdio transport only and keeps the same gates.

| Workspace                      | Measured Lines | Measured Branches | Measured Functions |  Measured Statements | Enforced Gate (L/B/F/S) |
| ------------------------------ | -------------: | ----------------: | -----------------: | -------------------: | ----------------------- |
| `@workspace/core`              |         95.50% |            87.35% |             96.83% |                  N/A | 88 / 80 / 90 / —        |
| `@workspace/providers`         |         94.96% |            80.30% |             87.11% |                  N/A | 85 / 80 / 85 / —        |
| `@workspace/llm`               |         99.54% |            98.34% |             92.31% |                  N/A | 85 / 80 / 85 / —        |
| `@workspace/logger`            |            N/A |               N/A |                N/A |                  N/A | 85 / 80 / 85 / —        |
| `@workspace/gateway-contracts` |         98.48% |            88.89% |            100.00% |                  N/A | 92 / 85 / 92 / —        |
| `@workspace/gateway-client`    |         94.44% |            85.82% |             88.33% |                  N/A | 85 / 80 / 85 / —        |
| `@workspace/agent-runtime`     |         94.37% |            87.21% |             96.57% |                  N/A | 85 / 80 / 85 / —        |
| `poros-cli`                    |         97.18% |            85.48% |            100.00% |                  N/A | 88 / 63 / 85 / —        |
| `@workspace/mcp-server`        |         97.51% |            88.18% |            100.00% |                  N/A | 85 / 72 / 85 / —        |
| `poros-mcp`                    |        100.00% |            80.00% |             90.91% |                  N/A | 85 / 72 / 85 / —        |
| `@workspace/gateway`           |         91.97% |            80.60% |             96.58% |               91.05% | 85 / 80 / 88 / 85       |
| `@workspace/mcp-worker`        |         91.64% |            82.22% |             93.72% |               90.16% | 85 / 80 / 85 / 85       |
| **Total (12 workspaces)**      |     **95.10%** |        **84.79%** |         **94.24%** | **90.53%** (Workers) | —                       |

### High-Risk Module Gates

Stricter gates are enforced on security- and correctness-critical modules:

- **Core Engine & Scheduler** (`dist/engine.js`, `dist/engine/`, `dist/scheduler/`): Lines ≥ 88% (measured 93.53%), Branches ≥ 82% (91.98%), Functions ≥ 90% (98.28%).
- **Gateway Auth & Authorization** (`src/auth/`, `src/middleware/auth.ts`): Lines ≥ 88% (90.43%), Branches ≥ 80% (84.72%), Functions ≥ 95% (100.00%), Statements ≥ 87% (88.24%).
- **Gateway Execution Pipeline** (`src/execute/`): Lines ≥ 88% (92.96%), Branches ≥ 78% (80.10%), Functions ≥ 90% (97.06%), Statements ≥ 88% (91.87%).
- **Gateway Rate Limit & Quota** (`src/middleware/rate-limit.ts`, `src/quota/`): Lines ≥ 90% (97.06%), Branches ≥ 75% (82.18%), Functions ≥ 95% (100.00%), Statements ≥ 90% (95.77%).
- **MCP Worker Auth, OAuth & Security Middleware** (`src/auth.ts`, `src/auth/`, `src/oauth.ts`, `src/oauth/`, `src/oauth-provider.ts`, `src/oauth-state.ts`, `src/mcp-http/`, `src/middleware/`): Lines ≥ 85% (92.10%), Branches ≥ 75% (82.19%), Functions ≥ 88% (94.74%), Statements ≥ 84% (90.93%).

## Policy

- Never exclude real production source files solely to pass a threshold.
- Never write assertion-free tests or mock out core behavior to inflate percentages.
- Report unsupported metrics honestly (`N/A` for statement coverage on Node V8 LCOV).
