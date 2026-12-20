# Poros Engineering Quality Overview

Poros `v0.5.3` maintains repeatable, zero-cost engineering quality gates across all 10 Poros production workspaces (`@workspace/core`, `@workspace/providers`, `@workspace/llm`, `@workspace/gateway-contracts`, `@workspace/gateway-client`, `@workspace/agent-runtime`, `poros-cli`, `poros-mcp`, `@workspace/gateway`, `@workspace/mcp-worker`).

All default automated quality checks run completely offline using synthetic fixtures and local Workers — **zero paid upstream API credits** and **zero production credentials** are used.

## Unified Quality Commands

| Command | Purpose | Runs in Default CI |
|---|---|---|
| `pnpm test:coverage` | Runs all 10 production workspace test suites with coverage collection and enforces baseline-calibrated & high-risk module gates. | Yes (grouped per CI job) |
| `pnpm analyze:quality` | Runs Oxlint quality/security rules and AST-based complexity, nesting, coupling, circular dependency (`0` enforced), unused export, and duplication analysis. | Yes (`quality-and-security` job) |
| `pnpm security:scan` | Runs `pnpm audit` (`--prod` vs `--dev`), tracked/untracked repository secret scanning, and static security checks. | Yes (`quality-and-security` job) |
| `pnpm --filter @workspace/core test:pbt` | Runs deterministic `fast-check` property-based test suites for scheduler, deduplication, ranking, and temporal invariants. | Yes (included in `@workspace/core` test & coverage runs) |
| `pnpm test:load` | Runs concurrent load validation (Smoke `1` → Stress `100` Core concurrency + local Gateway & MCP Workers). | Manual (`workflow_dispatch` in `.github/workflows/load-test.yml`) |

## Quality Guides

- [Code Coverage & Gates](coverage.md)
- [Static Analysis & Code Complexity](complexity.md)
- [Property-Based Testing](property-based-testing.md)
- [Automated Security Scanning](security-scanning.md)
- [Concurrent Load Testing](load-testing.md)
- [v0.5.3 Quality Report](v0.5.3-quality-report.md)

## Scope Boundaries

Starter Kit workspaces (`apps/web`, `packages/db`, `packages/ui`, `packages/typescript-config`) remain untouched at `0.7.1` and are excluded from Poros search/Gateway/MCP quality gates. Production dependency advisories affecting `apps/web` are still reported transparently by `pnpm security:scan` rather than hidden.
