# Continuous Integration

Poros CI is defined in [`.github/workflows/`](../.github/workflows/). Default jobs stay offline: synthetic fixtures, local Workers, and placeholder credentials only.

## Workflows

| Workflow | Trigger | Purpose |
| --- | --- | --- |
| [`ci.yml`](../.github/workflows/ci.yml) | Push to `main`, pull requests | Affected or full validation, including Web/UI |
| [`codeql.yml`](../.github/workflows/codeql.yml) | Push to `main`, pull requests targeting `main`, weekly schedule | CodeQL `security-extended` analysis |
| [`load-test.yml`](../.github/workflows/load-test.yml) | Manual `workflow_dispatch` | Offline concurrent load profiles |

Skill markdown under `skills/**/*.md` and `**/skills/**/*.md` is ignored by CI and CodeQL so documentation-only skill edits do not start those workflows. Do not add broader workflow-level path filters: required checks would stay pending when a workflow never starts.

Pull request runs cancel earlier in-progress runs of the same workflow for the same pull request. Different pull requests stay independent. `main` pushes, scheduled CodeQL, and manual load tests are not cancelled by this policy.

## CI architecture

```text
detect
  ├─ search-engine          (if search)
  ├─ gateway                (if gateway)
  ├─ agent-runtime-and-mcp  (if mcp)
  ├─ web                    (if web)
  ├─ quality-and-security   (if quality)
  └─ verify-lockfile        (if lockfile)
ci-result  (always; fails if detection failed, a required job failed,
            a required job was skipped, or a job was cancelled)
```

`main` pushes always run full validation. Pull requests classify the diff against the pull request base SHA. Missing comparison data, unknown paths, workflow edits, lockfile or root manifest changes, Turborepo config, shared scripts, and TypeScript config all fall back to full validation.

The existing job display names are unchanged so current required checks keep matching:

- `Standalone Search Engine`
- `Trusted Provider Gateway (Offline)`
- `Agent Runtime & MCP Surfaces (Offline)`
- `Static Quality Analysis & Security Gates`

New checks are `Detect Affected Workspaces`, `Web & Shared UI`, `verify-lockfile`, and `CI Result`. After this change lands, maintainers should add `CI Result` as a required status check. If branch protection currently requires `Check Lockfile Integrity`, replace that requirement with `verify-lockfile` or `CI Result`. This repository change does not edit GitHub rulesets.

## Affected-workspace rules

| Changed area | Validation |
| --- | --- |
| `apps/web/**`, `packages/ui/**`, `packages/db/**` | Web |
| `apps/cli/**` | Search, Gateway, MCP |
| `apps/gateway/**` | Gateway, MCP |
| `apps/mcp/**`, `apps/mcp-worker/**` | MCP |
| `packages/core/**`, `packages/providers/**`, `packages/llm/**`, `packages/agent-runtime/**` | Search, Gateway, MCP |
| `packages/gateway-client/**`, `packages/gateway-contracts/**` | Search, Gateway, MCP |
| `packages/typescript-config/**`, `pnpm-lock.yaml`, root `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `scripts/**`, `.github/**` | Full |
| Documentation-only (`docs/**/*.md`, root README/CHANGELOG/LICENSE) | Quality and security only |
| Skills markdown only | No application jobs if the workflow starts; workflow path ignore usually skips the run |
| Unknown paths | Full |

Mixed diffs run the union of selected jobs. Quality and security stay enabled whenever CI starts, except that a skills-markdown-only diff selects no application jobs. Lockfile verification runs when dependency manifests or the lockfile change, and during full validation.

Reproduce selection locally:

```sh
node scripts/detect-affected.mjs --files apps/web/app/page.tsx
node scripts/detect-affected.mjs --base origin/main --head HEAD
node --test scripts/*.test.mjs
```

## Local reproduction

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
node scripts/coverage.mjs --group search-engine
pnpm --filter poros-cli... --filter @workspace/gateway build
node scripts/coverage.mjs --group gateway
pnpm --filter @workspace/gateway test:e2e
pnpm --filter poros-cli... --filter poros-mcp... --filter @workspace/mcp-worker build
node scripts/coverage.mjs --group mcp
pnpm --filter @workspace/mcp-worker test:oauth-browser
pnpm --filter @workspace/mcp-worker test:e2e
pnpm --filter web --filter @workspace/ui lint
pnpm --filter @workspace/db db:generate
pnpm --filter web typecheck
pnpm --filter web test
pnpm --filter web build
pnpm analyze:quality
pnpm security:scan
```

CI runs the OAuth probe suite once, inside `test:e2e`. Keep `test:oauth-browser` for local consent debugging.

## Coverage artifacts and summaries

Each coverage group writes `coverage/summary-<group>.json` and uploads workspace coverage directories as `coverage-search-engine`, `coverage-gateway`, or `coverage-mcp`. Uploads use `if: always()` so a failed gate still preserves reports. Artifacts expire after 14 days.

Coverage gates fail when the threshold file is missing or malformed, a selected workspace produces no coverage, metrics are invalid, a required metric is unavailable, or a high-risk rule matches no files. `--report-only` still skips threshold enforcement. Existing thresholds are unchanged.

Job summaries list selected groups, coverage percentages, and gate failures.

## Browser diagnostics and Chrome provisioning

The MCP job reuses a runner Chrome or Chromium binary when it is executable and can launch headless. The resolved path is exported as `CHROME_PATH`. If no compatible browser is found, CI falls back to `browser-actions/setup-chrome` and fails if provisioning still cannot launch a browser.

On MCP or browser failure, CI uploads `.artifacts/oauth-ui` screenshots. Those fixtures use synthetic consent pages and placeholder codes only.

## Cache strategy

- pnpm store caching comes from `actions/setup-node` with `cache: pnpm`.
- Jobs do not cache `node_modules`.
- The Web job caches `apps/web/.next/cache` keyed by OS, lockfile, and Web/UI/DB sources.
- Turborepo remote caching is not enabled.
- Test and Worker integration results are not cached.
- Cache misses never skip validation.
