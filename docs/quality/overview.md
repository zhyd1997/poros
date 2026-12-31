# Poros Engineering Quality Overview

Poros enforces repeatable, zero-cost engineering quality gates across all 12 Poros production workspaces (`@workspace/core`, `@workspace/providers`, `@workspace/llm`, `@workspace/logger`, `@workspace/gateway-contracts`, `@workspace/gateway-client`, `@workspace/agent-runtime`, `@workspace/mcp-server`, `poros-cli`, `poros-mcp`, `@workspace/gateway`, `@workspace/mcp-worker`). The last full measured before-and-after report is the historical [v0.5.3 quality report](v0.5.3-quality-report.md).

All default automated quality checks run completely offline using synthetic fixtures and local Workers — **zero paid upstream API credits** and **zero production credentials** are used.

## Unified Quality Commands

| Command                                  | Purpose                                                                                                                                                                                                                 | Runs in Default CI                                                |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `pnpm test:coverage`                     | Runs all 12 production workspace test suites with coverage collection and enforces the current workspace and high-risk module gates.                                                                                    | Yes (Search Engine, Gateway, and MCP workflows)                   |
| `pnpm analyze:quality`                   | Runs Oxlint quality/security rules and AST-based complexity, nesting, coupling, circular dependency (`0` enforced), unused export, duplication, and strict `15/15/80/400/4/5` budget checks with tight legacy ratchets. | Yes (`Quality & Security` workflow)                               |
| `pnpm security:scan`                     | Runs validated `pnpm audit` (`--prod` vs `--dev`), tracked/untracked repository secret scanning, and static security checks.                                                                                            | Yes (`Quality & Security` workflow)                               |
| `pnpm --filter @workspace/core test:pbt` | Runs deterministic `fast-check` property-based test suites for scheduler, deduplication, ranking, and temporal invariants.                                                                                              | Yes (included in `@workspace/core` test & coverage runs)          |
| `pnpm test:load`                         | Runs concurrent load validation (Smoke `1` → Stress `100` Core concurrency + local Gateway & MCP Workers).                                                                                                              | Manual (`workflow_dispatch` in `.github/workflows/load-test.yml`) |
| `pnpm test:ci-scripts`                   | Runs coverage-gate, Chrome provisioning, and security-scan regression tests.                                                                                                                                           | Yes (`Quality & Security` workflow)                               |

## Quality Guides & Reports

- [v0.5.3 Engineering Quality Report](v0.5.3-quality-report.md)
- [Code Coverage & Gates](coverage.md)
- [Static Analysis & Code Complexity](complexity.md)
- [Property-Based Testing](property-based-testing.md)
- [Automated Security Scanning](security-scanning.md)
- [Concurrent Load Testing](load-testing.md)
- [Continuous Integration](../ci.md)

## Scope Boundaries

Starter Kit workspaces (`apps/web`, `packages/db`, `packages/ui`, `packages/typescript-config`) remain untouched at `0.7.1` and are excluded from Poros search/Gateway/MCP quality gates. Compatible transitive dependency upgrades and narrowly scoped same-major overrides apply across the workspace lockfile, and any findings affecting Starter Kit workspaces are still reported transparently by `pnpm security:scan`.
