# Poros documentation

Use this index to find the current operational guide for a task. Historical release reports stay in dated files and in [CHANGELOG.md](../CHANGELOG.md).

Current repository version: root [`package.json`](../package.json). Gateway contract and result schema versions are independent of that application version; see [Gateway HTTP API](gateway/api.md).

## Get started

- [Root README](../README.md) — project overview, offline mock search, and first commands. [简体中文](../README.zh-CN.md)
- [CLI](cli.md) — flags, config files, exit codes, and Direct versus Gateway mode
- [Configuration](configuration.md) — Worker variables, bindings, and local process environment

## Run an offline search

- [CLI](cli.md) — `pnpm poros search "Frontend" --providers mock --format json`
- [Search guide](search.md) — request shape, profiles, and response projections
- [Providers](providers.md) — `mock` is a synthetic fixture and is disabled on production Gateway principals

## Search with real providers

- [Search guide](search.md) — choose authorized providers, filters, budgets, and examples
- [Providers](providers.md) — credentials, pagination, and per-provider limits
- [Search quality](search-quality.md) — JobsPipe constraints, optional Exa follow-ups, evaluation, and Snapshot replay

## Use the CLI

- [CLI](cli.md) — install, build, search flags, and configuration precedence
- [Agent Skill CLI fallback](../skills/poros/references/cli-fallback.md) — Gateway CLI usage when MCP is unavailable

## Connect an AI agent

- [Agent integration](agents/README.md) — authoritative client compatibility matrix and dated verification evidence
- [Portable skill](../skills/poros/SKILL.md) — recommended MCP workflow and request mapping
- Client notes: [ChatGPT](agents/chatgpt.md), [Muse](agents/muse.md), [Claude](agents/claude-code.md), [Codex](agents/codex.md), [Cursor Cloud](agents/cursor-cloud-agents.md), [Grok](agents/grok-bot.md), [Antigravity](agents/google-antigravity.md)

## Configure local or remote MCP

- [Remote MCP](agents/remote-mcp.md) — Streamable HTTP, Bearer, OAuth, hybrid, and smoke checks
- [OAuth](oauth.md) — discovery, consent, refresh, and recovery
- Local stdio: `pnpm --filter poros-mcp... build` then `pnpm poros-mcp` (`apps/mcp-local`)

## Understand search profiles and budgets

- [Search guide](search.md) — `quick`, `standard`, `deep`, omitted profile, host bounds, retries, and deadlines
- [Architecture](architecture.md) — Core scheduling, filtering, ranking, and hosted versus CLI limits

## Choose and configure providers

- [Providers](providers.md) — capability matrix and option reference
- [Search quality](search-quality.md) — provider-specific JobsPipe and Exa options
- [Configuration](configuration.md) — Direct-mode environment keys and Gateway Secrets Store bindings
- [Gateway operations](gateway/operations.md#10-structured-worker-logs-and-search-diagnostics) — Worker log levels, request correlation, and search diagnostics

## Improve search quality

- [Search quality](search-quality.md) — evidence semantics, optional paid follow-ups, offline `pnpm eval:search`
- [Offline benchmarks](benchmarks.md) — synthetic timing samples, distinct from labeled quality evaluation

## Self-host Poros

- [Deployment](deployment.md) — first-time Cloudflare deploy, routine upgrades, and verification
- [Gateway operations](gateway/operations.md) — provisioning, principals, quotas, and credential rotation
- [Gateway architecture](gateway/architecture.md) — request lifecycle and trust boundary

## Upgrade an existing deployment

- [Deployment](deployment.md) — what to rebuild, production override files, and rollback
- [OAuth](oauth.md) — MCP-only OAuth updates versus Gateway contract changes
- [CHANGELOG](../CHANGELOG.md) — compatibility notes for each application version

## Configure OAuth and credentials

- [OAuth](oauth.md) — rollout, hybrid mode, renewal, and signing-key rotation
- [Gateway operations](gateway/operations.md) — `GATEWAY_PRINCIPALS_JSON` and Secrets Store
- [Security](security.md) — credential isolation, token validation, and disclosure

## Troubleshoot failures

- [Troubleshooting](troubleshooting.md) — symptom-based diagnostics for Gateway and remote MCP
- [Remote MCP](agents/remote-mcp.md) — transport, Origin, and smoke-test failures

## Understand architecture and security

- [Architecture](architecture.md) — implemented packages, request paths, and search engine behavior
- [Gateway architecture](gateway/architecture.md) — Gateway isolation, quotas, and authentication
- [Gateway HTTP API](gateway/api.md) — `/health`, `/v1/capabilities`, and execute contracts
- [Security](security.md) — current controls; not a third-party audit

## Contribute and run quality checks

- [AGENTS.md](../AGENTS.md) — repository conventions
- [CI](ci.md) — GitHub Actions workflows and native path filters
- [Quality overview](quality/overview.md) — coverage, complexity, property tests, security scan, and load tests

## Review release history and roadmap

- [CHANGELOG](../CHANGELOG.md) — release notes
- [Roadmap](roadmap.md) — completed phases and deferred work
- [v0.4.0 report](release-0.4.0.md), [v0.5.0 report](release-0.5.0.md), [v0.5.3 quality report](quality/v0.5.3-quality-report.md)
