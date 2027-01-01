# Poros

**The open-source job search engine for AI agents.**

[English](README.md) | [简体中文](README.zh-CN.md)

Poros (πόρος — Ancient Greek for a *passage*, *resource*, or *way forward*) is an agent-agnostic, multi-provider job search engine and [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server. Agents discover, filter, deduplicate, and rank jobs through one structured interface without receiving upstream API keys.

Local searches need no database, web server, or LLM key. Cloudflare Workers power optional remote MCP and credential isolation.

[![M8ven Score](https://m8ven.ai/badge/mcp/zhyd1997-poros-hzcg9u?variant=verified)](https://m8ven.ai/mcp/zhyd1997-poros-hzcg9u?s=readme)
[![Quality & Security](https://github.com/zhyd1997/poros/actions/workflows/quality.yml/badge.svg)](https://github.com/zhyd1997/poros/actions/workflows/quality.yml)
[![CodeQL](https://github.com/zhyd1997/poros/actions/workflows/codeql.yml/badge.svg)](https://github.com/zhyd1997/poros/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.5.7-informational.svg)](package.json)
[![MCP](https://img.shields.io/badge/MCP-stdio%20%7C%20Streamable%20HTTP-black.svg)](docs/agents/README.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-5%2B-3178C6.svg)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020.svg)](docs/gateway/architecture.md)

> The M8ven badge is an independent third-party trust score for this MCP server. It is **not** an official certification from the MCP specification maintainers or any AI platform.

Poros does **not** guarantee that every returned listing is still open, recent, or fully accurate. Upstream data can be stale, incomplete, or conflicting.

## Core capabilities

- Multi-provider search with one request schema
- Cross-source deduplication with evidence-aware merges
- Hard filters and soft ranking preferences, including explicit uncertainty (`confirmed` / `inferred` / `unknown` / `conflicting`)
- Request budgets, deadlines, retries, cancellation, and partial results
- MCP tools with `compact` / `standard` / `full` projections
- Credential isolation through an optional Trusted Provider Gateway
- Portable Agent Skill at [`skills/poros/SKILL.md`](skills/poros/SKILL.md)

Details: [search guide](docs/search.md), [architecture](docs/architecture.md).

## Architecture

Poros shares one runtime-agnostic search engine across the CLI, local stdio MCP, and remote Streamable HTTP MCP. Local execution needs no database, web server, or LLM. Direct mode runs Provider adapters in the invoking process; an optional Trusted Provider Gateway isolates upstream credentials for hosted execution.

![Poros architecture overview: CLI, local MCP, and remote MCP share the search engine, which uses direct execution or the Trusted Provider Gateway to reach Provider adapters](docs/images/architecture.jpg)

<details>
<summary>Detailed architecture diagram</summary>

The diagram below shows runtime invocation inside each host. Shared libraries execute in that host; they are not separately deployed services. Core calls adapters registered by the host through the `SearchProvider` contract and does not import concrete Provider packages. Local and hosted adapters are separate runtime instances of `@workspace/providers`. A Cloudflare Service Binding does not bypass Gateway authentication, authorization, rate limits, or quotas.

```mermaid
flowchart TD
    CLI["CLI"]
    LOCAL["Local MCP stdio"]
    REMOTE["Remote MCP HTTP"]
    LOCAL --> MCP["Shared MCP Server"]
    REMOTE --> MCP
    CLI --> RUNTIME["Shared Agent Runtime"]
    MCP --> RUNTIME
    RUNTIME --> CORE["Core Search Engine"]
    CORE -->|"Direct"| LOCAL_ADAPTERS["Local Provider Adapters"]
    CORE -->|"Gateway"| CLIENT["Gateway Client"]
    CORE -->|"Fixture"| MOCK["Mock Provider"]
    CLIENT --> GW["Trusted Provider Gateway"]
    GW --> HOSTED_ADAPTERS["Hosted Provider Adapters"]
    GW --- SECURITY["Auth, rate limits, quotas, secrets"]
    LOCAL_ADAPTERS --> API["Upstream Provider APIs"]
    HOSTED_ADAPTERS --> API
```

Host-specific mode restrictions are listed in [Execution modes](#execution-modes). Engineering detail lives in [architecture](docs/architecture.md) and [Gateway architecture](docs/gateway/architecture.md).

</details>

### Monorepo structure

Poros is a pnpm workspace managed by Turborepo.

| Directory | Responsibility |
| --- | --- |
| [`apps/cli`](apps/cli) | CLI entry point |
| [`apps/mcp-local`](apps/mcp-local) | Local stdio MCP transport |
| [`apps/mcp-worker`](apps/mcp-worker) | Remote Streamable HTTP MCP transport and authentication |
| [`apps/gateway`](apps/gateway) | Trusted Provider Gateway |
| [`apps/web`](apps/web) | Poros website and landing page; not on the search path |
| [`packages/core`](packages/core) | Search engine and domain contracts |
| [`packages/agent-runtime`](packages/agent-runtime) | Shared runtime assembly, host bounds, and execution primitives |
| [`packages/mcp-server`](packages/mcp-server) | Transport-independent MCP tools and response packaging |
| [`packages/providers`](packages/providers) | Upstream Provider adapters |
| [`packages/gateway-client`](packages/gateway-client) | Gateway transport and executor-backed Providers |
| [`packages/gateway-contracts`](packages/gateway-contracts) | Shared Gateway protocol schemas |
| [`packages/llm`](packages/llm) | Optional query expansion |
| [`packages/logger`](packages/logger) | Structured logging primitives used by the Gateway and remote MCP Worker |
| [`packages/db`](packages/db) | Database infrastructure supporting the web workspace |
| [`packages/ui`](packages/ui) | Shared UI components |
| [`packages/typescript-config`](packages/typescript-config) | Shared compiler configuration across the monorepo |
| [`skills/poros`](skills/poros) | Portable Agent Skill |
| [`docs`](docs) | Technical documentation |

The website and database packages are not required for CLI or standalone MCP searches. `@workspace/typescript-config` is a build-time compiler dependency used across the monorepo, not a runtime search service. `@workspace/logger` is cross-cutting Worker infrastructure, not a sequential search stage. Operational logs are not an authoritative billing ledger.

### Execution modes

| Execution mode | CLI | Local MCP | Remote MCP |
| --- | --- | --- | --- |
| `direct` | Default | Supported | Unsupported |
| `gateway` | Supported | Default | Only supported mode |
| `fixture` | Unsupported | Supported | Unsupported |

- **`direct`**: Provider adapters execute in the local process and use locally available credentials when a Provider requires them. Some Providers, such as Greenhouse public boards and Mock, need no API key.
- **`gateway`**: Provider operations execute inside the Trusted Provider Gateway. Search orchestration stays in the invoking host. Gateway mode never falls back to local Provider credentials.
- **`fixture`**: Offline deterministic Mock Provider execution for supported MCP development and testing.

`mock` is a Provider. `fixture` is an execution mode. The CLI offline mock example runs in default `direct` mode with `--providers mock`. The CLI configuration resolver disables `fixture`. Production Gateway principals disable the Mock Provider.

These modes are separate from search profiles (`quick`, `standard`, `deep`), MCP authentication modes (Bearer, OAuth, hybrid), MCP transports (stdio and Streamable HTTP), and response projections (`compact`, `standard`, `full`).

Optional LLM query expansion stays off unless a host configures it. Gateway-backed expansion also requires Gateway authorization and policy. Ordinary job search needs no LLM API key.

Configuration: [docs/configuration.md](docs/configuration.md). Deployment: [docs/deployment.md](docs/deployment.md). CLI flags: [docs/cli.md](docs/cli.md).

## Quick Start

**Requirements:** Node.js `>=22.21.1`, pnpm `12.26.0` (see root [`package.json`](package.json)).

```sh
git clone https://github.com/zhyd1997/poros.git
cd poros
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
```

### Offline mock search (no API keys)

```sh
pnpm poros search "Frontend" --providers mock --format json
```

The mock provider returns synthetic postings. Use it to inspect schemas and CLI output without buying credits.

### Real-provider search (placeholder credentials)

```sh
export EXA_API_KEY="your-exa-api-key"
pnpm poros search "TypeScript Engineer" --providers exa --remote --limit 10 --format json
```

This call can spend Exa credits. Other providers need their own keys; see [providers](docs/providers.md).

Gateway mode keeps upstream keys out of the CLI environment:

```sh
export POROS_EXECUTION_MODE=gateway
export POROS_GATEWAY_URL="https://gateway.example.com"
export POROS_GATEWAY_TOKEN="pgw_your_scoped_token"
pnpm poros search "Frontend Engineer" --providers exa,jobspipe --format json
```

### Local MCP server

```sh
pnpm --filter poros-mcp... build
POROS_EXECUTION_MODE=fixture pnpm poros-mcp
```

Stdio MCP defaults to Gateway mode. Use `fixture` for offline exploration or `direct` when local upstream keys are present. Never put credentials in tool arguments.

CLI flags: [docs/cli.md](docs/cli.md). Search workflow: [docs/search.md](docs/search.md).

## Supported providers

Registry: [`packages/providers/src/catalog.ts`](packages/providers/src/catalog.ts). Listed adapters are implemented and offline contract-verified. Live checks are opt-in.

| Provider | Credentials |
| --- | --- |
| Exa | `EXA_API_KEY` |
| Firecrawl | `FIRECRAWL_API_KEY` |
| SerpApi | `SERPAPI_API_KEY` or `SERPAPI_KEY` |
| Headcount Labs | `HEADCOUNTLABS_API_KEY` |
| Jobo | `JOBO_API_KEY` |
| JobPostings | `JOBPOSTINGS_API_KEY` |
| JobsPipe | `JOBSPIPE_API_KEY` or `sandbox: true` |
| TheirStack | `THEIRSTACK_API_KEY` |
| Greenhouse | Public boards; requires `options.boards` |
| Mock | None; disabled on production Gateway principals |

HiringCafe is **not** implemented. Capability matrix: [docs/providers.md](docs/providers.md). JobsPipe constraints and optional Exa follow-ups: [docs/search-quality.md](docs/search-quality.md). Both Exa follow-ups default to off and can incur extra cost.

## MCP integration

| Transport | Package | Typical use |
| --- | --- | --- |
| Local stdio | `apps/mcp-local` (`pnpm poros-mcp`) | IDE agents and local sandboxes |
| Remote Streamable HTTP | `apps/mcp-worker` | Hosted agents. Bearer by default; OAuth or hybrid when enabled |

Shared tools live in `@workspace/mcp-server`. Clients that still launch `apps/mcp/bin/poros-mcp` should use `apps/mcp-local/bin/poros-mcp`.

| Tool | Purpose |
| --- | --- |
| `poros_get_capabilities` | Filters, bounds, projections, profiles, auth requirements |
| `poros_list_providers` | Authorized and available providers; Gateway mode includes `principalId` |
| `poros_validate_request` | Validate before spending credits |
| `poros_search` | Execute a bounded multi-provider search |

Recommended order: capabilities → providers → validate → search.

```json
{
  "mcpServers": {
    "poros": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer pgw_your_scoped_token"
      }
    }
  }
}
```

That JSON is the Bearer path. ChatGPT uses OAuth: give it the `https://…/mcp` URL and allow Dynamic Client Registration. Enter the Gateway principal token on the Poros consent page, not in the client config.

| Method | When to use it |
| --- | --- |
| Bearer | The client can set a static `Authorization` header. Default |
| OAuth 2.1 | The client registers itself and can open a browser. ChatGPT uses this path |
| Hybrid | One MCP URL must accept both. Legacy tokens must be listed by SHA-256 digest |

Client compatibility evidence lives in [docs/agents/README.md](docs/agents/README.md). Remote setup: [docs/agents/remote-mcp.md](docs/agents/remote-mcp.md). OAuth: [docs/oauth.md](docs/oauth.md).

## Self-hosting

Poros is MIT-licensed and self-hostable:

1. Local CLI and stdio MCP
2. Trusted Provider Gateway on Cloudflare Workers
3. Remote MCP Worker in front of that Gateway

Start with [docs/deployment.md](docs/deployment.md). Provisioning and principals: [docs/gateway/operations.md](docs/gateway/operations.md). Configuration: [docs/configuration.md](docs/configuration.md).

This repository does **not** advertise a managed commercial Poros hosting product.

## Documentation

Task index: [docs/README.md](docs/README.md).

- Search: [docs/search.md](docs/search.md)
- Deploy and upgrade: [docs/deployment.md](docs/deployment.md)
- Architecture and security: [docs/architecture.md](docs/architecture.md), [docs/security.md](docs/security.md)
- Troubleshooting: [docs/troubleshooting.md](docs/troubleshooting.md)
- Release history: [CHANGELOG.md](CHANGELOG.md)

## Contributing and license

Contributions are welcome via [GitHub Issues](https://github.com/zhyd1997/poros/issues), [Pull Requests](https://github.com/zhyd1997/poros/pulls), and [Discussions](https://github.com/zhyd1997/poros/discussions).

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
pnpm test
pnpm lint
pnpm typecheck
```

Conventions: [AGENTS.md](AGENTS.md). CI: [docs/ci.md](docs/ci.md). Quality: [docs/quality/overview.md](docs/quality/overview.md).

**License:** [MIT](LICENSE) © Yadong (Adam) Zhang
