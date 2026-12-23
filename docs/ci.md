# Continuous Integration

Poros CI is defined in [`.github/workflows/`](../.github/workflows/). Default jobs stay offline: synthetic fixtures, local Workers, and placeholder credentials only.

## Workflows

| Workflow                                              | Trigger                                                         | Purpose                                       |
| ----------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------- |
| [`ci.yml`](../.github/workflows/ci.yml)               | Push to `main`, every pull request                              | Affected or full validation, including Web/UI |
| [`codeql.yml`](../.github/workflows/codeql.yml)       | Push to `main`, pull requests targeting `main`, weekly schedule | CodeQL `security-extended` analysis           |
| [`load-test.yml`](../.github/workflows/load-test.yml) | Manual `workflow_dispatch`                                      | Offline concurrent load profiles              |

Every pull request starts CI. CodeQL runs independently for pull requests targeting `main`, pushes to `main`, and its weekly schedule. Neither workflow uses a pull-request `paths-ignore` filter. Skills and documentation changes still produce the applicable required checks, including `CI Result` and `CodeQL (javascript-typescript)`.

Pull request runs cancel earlier in-progress runs of the same workflow for the same pull request. Different pull requests stay independent. `main` pushes and scheduled CodeQL runs use the unique run id, so a newer pending run cannot replace an older pending run. Manual load tests are not cancelled by this policy.

## CI architecture

```text
detect
  ├─ search-engine          (if search)
  ├─ gateway                (if gateway)
  ├─ agent-runtime-and-mcp  (if mcp)
  ├─ web                    (if web)
  ├─ quality-and-security   (if quality)
  └─ verify-lockfile        (if lockfile)
ci-result  (always; fails if detection failed, detection outputs
            are incomplete, a required job failed, a required job
            was skipped, or a job was cancelled)
```

The detector checks out full history (`fetch-depth: 0`). It reports the trigger, full validation and fallback flags, reason, and selected and skipped validation groups in the log and job summary.

- **Pull requests** compare the merge base of `github.event.pull_request.base.sha` and `github.sha` with `github.sha`. The detector combines all affected groups in the table below.
- **Pushes to main** compare `github.event.before` directly with `github.sha`. This covers the net change across the entire push, including multiple commits and changes of ancestry. Only a nonempty diff consisting entirely of recognized Skills and documentation qualifies for lightweight validation. Any other change runs every group.
- **Full validation** selects all six groups. Policy decisions such as a workflow edit, application code on main, an explicit `--full`, or a scheduled detector invocation set `fallback=false`. Unknown paths, missing comparison data, invalid or all-zero push SHAs, unavailable commits, a failed merge-base or diff, and empty results select every group with `fallback=true`. If detection itself fails or produces incomplete required outputs, `CI Result` fails.

The existing job display names are unchanged so current required checks keep matching:

- `Standalone Search Engine`
- `Trusted Provider Gateway (Offline)`
- `Agent Runtime & MCP Surfaces (Offline)`
- `Static Quality Analysis & Security Gates`

New checks are `Detect Affected Workspaces`, `Web & Shared UI`, `verify-lockfile`, and `CI Result`. After this change lands, maintainers should add `CI Result` as a required status check. If branch protection currently requires `Check Lockfile Integrity`, replace that requirement with `verify-lockfile` or `CI Result`. If CodeQL is required, keep `CodeQL (javascript-typescript)` required; it now runs for every pull request targeting `main`. This repository change does not edit GitHub rulesets.

## Affected-workspace rules

Lightweight runs execute Detect Affected Workspaces, Static Quality Analysis & Security Gates, and CI Result. They skip application builds, coverage suites, browser E2E, and `verify-lockfile`. The quality job still installs with the frozen lockfile, tests CI scripts, runs quality and security scans, and performs dependency review on pull requests.

The detector classifies paths before applying workspace rules. It checks both sides of renames and includes deletions without opening files or resolving symlinks.

- **Skills** include `skills-lock.json`, `skills/**`, and `<agent>/skills/**` directly under the repository root or a workspace root (`apps/<name>/` or `packages/<name>/`). Supported agent directories are `.agents`, `.claude`, `.devin`, `.grok`, and `.ona`. All file types count, including extensionless symlinks, Markdown, scripts, tests, fixtures, and assets. For example, `apps/web/.agents/skills/tool/test.py` qualifies. `apps/web/app/skills/page.tsx` and `packages/providers/src/extraction/skills.ts` are application code.
- **Documentation** includes `docs/**/*.md`, root `README.md`, `README.zh-CN.md`, `CHANGELOG.md`, `LICENSE`, `CODE_OF_CONDUCT.md`, and `AGENTS.md`, plus workspace-root `README.md`, `AGENTS.md`, and `BRAND-ASSETS.md`.

For pull requests, quality and security always run. The table lists the additional groups. Workspace dependency manifests also select `verify-lockfile`. Adding Skills or documentation leaves those selections unchanged. For example, Skills plus Gateway code selects Gateway and MCP, and adding Web code also selects Web.

| Changed area                                                                                                                                                                                       | Validation           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `apps/web/**`, `packages/ui/**`, `packages/db/**`                                                                                                                                                  | Web                  |
| `apps/cli/**`                                                                                                                                                                                      | Search, Gateway, MCP |
| `apps/gateway/**`                                                                                                                                                                                  | Gateway, MCP         |
| `apps/mcp-local/**`, `apps/mcp-worker/**`, `packages/mcp-server/**`                                                                                                                                | MCP                  |
| `packages/core/**`, `packages/providers/**`, `packages/llm/**`, `packages/agent-runtime/**`                                                                                                        | Search, Gateway, MCP |
| `packages/gateway-client/**`, `packages/gateway-contracts/**`                                                                                                                                      | Search, Gateway, MCP |
| `packages/typescript-config/**`, `pnpm-lock.yaml`, root `package.json`, `pnpm-workspace.yaml`, `turbo.json`, root `tsconfig.json`, root Oxlint and Oxfmt configuration, `scripts/**`, `.github/**` | Full                 |
| Skills, documentation, or a mix of both                                                                                                                                                            | None                 |
| Unknown paths                                                                                                                                                                                      | Full (fallback)      |

### Reproduce selection locally

```sh
# Inspect paths without requiring them to exist.
node scripts/detect-affected.mjs --files .devin/skills/example apps/web/skills-lock.json docs/ci.md
node scripts/detect-affected.mjs --files skills/poros/SKILL.md apps/gateway/src/index.ts

# Compare a PR branch against its merge base.
GITHUB_EVENT_NAME=pull_request node scripts/detect-affected.mjs --base origin/main --head HEAD

# Replay the main push that merged PR #63 using both full commit SHAs.
GITHUB_EVENT_NAME=push node scripts/detect-affected.mjs \
  --base 02db1167e00acbcd4a925d546b1f4e8578ade8d2 \
  --head d1fc91925ee6a20694dab5a27eac9e5d4a77f8f8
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
pnpm --filter poros-cli... --filter @workspace/mcp-server --filter poros-mcp... --filter @workspace/mcp-worker build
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

Coverage gates fail when the threshold file is missing or malformed, a selected workspace has no threshold definition, a selected workspace produces no coverage, metrics are invalid, a required metric is unavailable, or a high-risk rule matches no files. `--report-only` still skips threshold enforcement. Existing thresholds are unchanged.

Job summaries list selected groups, coverage percentages, and gate failures.

## Browser diagnostics and Chrome provisioning

The MCP job reuses a runner Chrome or Chromium binary when it is executable and can launch headless. The resolved path is exported as `CHROME_PATH` and is the same path passed to the E2E step. If no compatible browser is found, CI falls back to `browser-actions/setup-chrome` and fails if provisioning still cannot launch a browser. Generic `node --test scripts/*.test.mjs` does not require a real browser.

On MCP or browser failure, CI uploads `.artifacts/oauth-ui` screenshots. Those fixtures use synthetic consent pages and placeholder codes only.

## Cache strategy

- pnpm store caching comes from `actions/setup-node` with `cache: pnpm`.
- Jobs do not cache `node_modules`.
- The Web job caches `apps/web/.next/cache` keyed by OS, lockfile, and Web/UI/DB sources.
- Turborepo remote caching is not enabled.
- Test and Worker integration results are not cached.
- Cache misses never skip validation.
