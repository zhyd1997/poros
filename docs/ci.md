# Continuous Integration

Poros CI is defined in [`.github/workflows/`](../.github/workflows/). Default jobs stay offline: synthetic fixtures, local Workers, and placeholder credentials only. Documentation navigation: [docs/README.md](README.md).

Each workflow starts, runs, and reports independently. Path-filtered workflows use GitHub Actions native `paths` filters. There is no custom change detector, result aggregator, or third-party path-filter action.

## Workflows

| Workflow | File | Trigger | Purpose |
| --- | --- | --- | --- |
| Search Engine | [`search.yml`](../.github/workflows/search.yml) | Push to `main`, pull requests, matching paths | Standalone CLI, core, providers, and related libraries |
| Gateway | [`gateway.yml`](../.github/workflows/gateway.yml) | Push to `main`, pull requests, matching paths | Trusted Provider Gateway, CLI-to-Worker E2E |
| MCP | [`mcp.yml`](../.github/workflows/mcp.yml) | Push to `main`, pull requests, matching paths | Agent runtime, local MCP, remote MCP Worker |
| Web | [`web.yml`](../.github/workflows/web.yml) | Push to `main`, pull requests, matching paths | Next.js app, shared UI, and database package |
| Quality & Security | [`quality.yml`](../.github/workflows/quality.yml) | Every push to `main` and every pull request | Static quality, security scan, CI script tests, dependency review |
| Lockfile | [`lockfile.yml`](../.github/workflows/lockfile.yml) | Push to `main`, pull requests, matching paths | Frozen lockfile and strict peer dependency install |
| CodeQL | [`codeql.yml`](../.github/workflows/codeql.yml) | Push to `main`, pull requests targeting `main`, weekly schedule | CodeQL `security-extended` analysis |
| Load Test | [`load-test.yml`](../.github/workflows/load-test.yml) | Manual `workflow_dispatch` | Offline concurrent load profiles |

Pull request runs cancel earlier in-progress runs of the same workflow for the same pull request. Different workflows use different concurrency groups, so Search Engine cannot cancel Web. Different pull requests stay independent. `main` pushes and scheduled CodeQL runs use the unique run id, so a newer pending run cannot replace an older pending run. Manual load tests are not cancelled by this policy.

Job display names:

- `Standalone Search Engine`
- `Trusted Provider Gateway (Offline)`
- `Agent Runtime & MCP Surfaces (Offline)`
- `Web & Shared UI`
- `Static Quality Analysis & Security Gates`
- `verify-lockfile`
- `CodeQL (javascript-typescript)`

## Path filters

Pull requests and `main` pushes use the same path lists. Each workflow defines that list once with a YAML anchor and reuses it with an alias. Positive patterns come first. Later `!` patterns exclude workspace Skills, Skills lockfiles, and workspace documentation that would otherwise match a positive path. A workflow runs when at least one changed file matches a remaining positive pattern.

GitHub evaluates `paths` in order:

- A later negative pattern excludes a previously included path.
- A later positive pattern can include a path again.
- The same event cannot use both `paths` and `paths-ignore`.

Root Skills and documentation paths such as `skills/**`, `.agents/skills/**`, `skills-lock.json`, `docs/**/*.md`, and root `README.md` never match the application path allowlists, so those workflows do not list them as exclusions.

Application workflows keep only exclusions that can intersect a positive path:

- `apps/*/.agents/skills/**`, `apps/*/.claude/skills/**`, `packages/*/.agents/skills/**`, `packages/*/.claude/skills/**`
- `apps/*/skills-lock.json`, `packages/*/skills-lock.json`
- Workspace `README.md`, `AGENTS.md`, and `BRAND-ASSETS.md`

`apps/web/.agents/skills/**`, `apps/web/.claude/skills/**`, and `apps/web/skills-lock.json` do not start Web. Nested application files such as `apps/web/app/skills/page.tsx` and `packages/providers/src/extraction/skills.ts` still start the matching application workflow.

Quality & Security runs `node --test scripts/*.test.mjs`, including `scripts/security-scan.test.mjs`. Changing `scripts/security-scan.mjs` therefore re-runs those regression tests without starting Search Engine.

Quality & Security has no path filter. It runs for Skills-only and documentation-only changes and can serve as a stable required check. CodeQL keeps its original event conditions and also has no path filter.

GitHub skips a path-filtered workflow when no changed file remains after filtering. Native filters also accept GitHub's documented limits: a diff with more than 3,000 files, a timed-out diff, or a push with more than 1,000 commits can change whether a filtered workflow starts. This repository does not add a fallback detector for those cases.

Unknown paths that match no application workflow do not start Search, Gateway, MCP, Web, or Lockfile. Quality & Security still runs.

## Trigger matrix

| Change | Search | Gateway | MCP | Web | Lockfile |
| --- | --- | --- | --- | --- | --- |
| Skills only | No | No | No | No | No |
| Docs only | No | No | No | No | No |
| Web source | No | No | No | Yes | No |
| UI source | No | No | No | Yes | No |
| DB source | No | No | No | Yes | No |
| Gateway source | No | Yes | Yes | No | No |
| MCP Worker source | No | No | Yes | No | No |
| MCP Local source | No | No | Yes | No | No |
| Core source | Yes | Yes | Yes | No | No |
| Providers source | Yes | Yes | Yes | No | No |
| Logger source | No | Yes | Yes | No | No |
| `pnpm-lock.yaml` | Yes | Yes | Yes | Yes | Yes |
| Skills + Web source | No | No | No | Yes | No |
| Skills + Gateway source | No | Yes | Yes | No | No |

Workspace `package.json` changes start Lockfile and the application workflows that already watch that workspace. Shared files such as `turbo.json`, root `tsconfig.json`, `packages/typescript-config/**`, Oxlint/Oxfmt config, and `.github/actions/**` start every application workflow. Each workflow also lists its own YAML file, so editing `web.yml` starts Web only.

Search, Gateway, and MCP watch the coverage runner. MCP also watches Chrome resolution because that job provisions a browser. Quality & Security always runs, so quality and security scripts do not need application path entries.

## Adding CI coverage for a workspace

1. Add the workspace path to every workflow whose jobs build, typecheck, lint, or test that workspace or a dependent app.
2. Keep the same path list on `push` and `pull_request`.
3. Put workspace Skills and documentation exclusions after the positive patterns. Root Skills and docs paths do not need exclusions unless a positive pattern can match them.
4. Add the workspace `package.json` to Lockfile through the existing `apps/*/package.json` or `packages/*/package.json` patterns.
5. If the new workspace needs a new job, add a dedicated workflow rather than restoring a shared detector.

Do not exclude `**/skills/**` or `**/*.md`. Those patterns can hide application directories or Markdown that the product actually uses.

## Required status checks

This repository change does not edit GitHub branch protection or rulesets.

Path-filtered workflows are a poor fit for always-required checks. When GitHub skips a workflow because of path filters, the associated check stays pending and a required check can block the pull request.

`Quality & Security` and `CodeQL (javascript-typescript)` run without path filters on their configured events, so they can stay required. After this change, `CI Result` no longer exists.

If maintainers require only Quality & Security and CodeQL, a failed Search, Gateway, MCP, Web, or Lockfile run will not automatically block merge. Require those application checks only when every pull request is expected to start them, or accept that skipped path-filtered checks stay pending.

If branch protection still requires `CI`, `CI Result`, `Detect Affected Workspaces`, or `Check Lockfile Integrity`, replace those names with the checks the repository actually wants to enforce.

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
node --test scripts/*.test.mjs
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
