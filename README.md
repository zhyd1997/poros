# Poros

**The open-source job search engine for AI agents.**

[English](README.md) | [简体中文](README.zh-CN.md)

Poros (πόρος — Ancient Greek for a *passage*, *resource*, or *way forward*) is an agent-agnostic, multi-provider job search engine and [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server. It helps AI agents discover, aggregate, filter, deduplicate, and rank job opportunities across independent search providers through one structured interface — without handing upstream API credentials to external agents.

Local searches need no database, web server, or LLM key. Cloudflare Workers power optional remote MCP and credential isolation; they are not required for CLI or offline use.

[![M8ven Score](https://m8ven.ai/badge/mcp/zhyd1997-poros-hzcg9u?variant=verified)](https://m8ven.ai/mcp/zhyd1997-poros-hzcg9u?s=readme)
[![Quality & Security](https://github.com/zhyd1997/poros/actions/workflows/quality.yml/badge.svg)](https://github.com/zhyd1997/poros/actions/workflows/quality.yml)
[![CodeQL](https://github.com/zhyd1997/poros/actions/workflows/codeql.yml/badge.svg)](https://github.com/zhyd1997/poros/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.5.4-informational.svg)](package.json)
[![MCP](https://img.shields.io/badge/MCP-stdio%20%7C%20Streamable%20HTTP-black.svg)](docs/agents/README.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-5%2B-3178C6.svg)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020.svg)](docs/gateway/architecture.md)

> The M8ven badge reflects an independent third-party trust score for this MCP server. It is **not** an official certification from the MCP specification maintainers or any AI platform.

---

## Why Poros?

Job discovery for agents is fragmented and brittle:

| Problem | What goes wrong | How Poros helps |
| --- | --- | --- |
| Fragmented sources | Agents juggle many boards, ATS feeds, and web indexes | One request schema across multiple providers |
| Duplicate listings | The same role appears on several platforms | Cross-source canonical URL deduplication and evidence-aware merges |
| Inconsistent metadata | Dates, remote flags, and employment types disagree or are missing | Epistemic field states (`confirmed` / `inferred` / `unknown` / `conflicting`) and temporal windows |
| Repetitive tool calls | Agents reimplement multi-provider fan-out per host | Concurrent orchestration with shared ranking and diagnostics |
| Unpredictable API spend | Unbounded retries and oversized pages burn credits | Configurable request budgets, deadlines, retries, and cancellation |
| Oversized tool output | Large search payloads truncate or blow agent context | MCP response projections and UTF-8 response byte budgets |
| Credential exposure | Upstream keys land in agent sandboxes or chat logs | Trusted Provider Gateway isolates secrets behind scoped Bearer tokens |

Poros complements agent reasoning — it does not replace it. Agents keep host memory, preference judgment, and final selection; Poros executes bounded, deterministic search and returns provenance-rich results.

**Important:** Poros does **not** guarantee that every returned listing is still open, recent, or fully accurate. Upstream data can be stale, incomplete, or conflicting; results surface uncertainty instead of inventing certainty.

---

## Key Features

- **Multi-provider search** — fan out across web discovery, job APIs, and ATS boards in one run
- **Unified schemas** — versioned request and result envelopes shared by CLI, MCP, and embeds
- **Concurrent execution** — abort-aware scheduling with per-provider and total request budgets
- **Cross-source deduplication** — merge duplicates while preserving independent source evidence
- **Explainable ranking** — deterministic, weighted scores with contribution breakdowns
- **Capability-aware filtering** — push filters upstream only when recall-safe; otherwise evaluate locally
- **Temporal verification** — publication windows, relative-date reconciliation, optional public-page verification
- **Provenance & evidence** — every opportunity keeps sources, evidence snippets, and retrieval metadata
- **Explicit uncertainty** — conflicting or incomplete fields stay visible via `fieldStates` and `matchStatus`
- **Search scope orchestration** — combined or per-scope web discovery plans (`exa`, `firecrawl`)
- **Failure isolation** — one timed-out or unauthorized provider yields partial results, not a total blackout
- **Timeouts, retries, cancellation** — deadline-aware retries; distinct timeout vs cancellation stop reasons
- **MCP projections & byte budgets** — `compact` / `standard` / `full` plus recommended 8–64 KiB budgets (`v0.3.3+`)
- **Credential isolation** — Gateway mode keeps upstream API keys out of agent environments
- **Optional LLM expansion** — deterministic mock expander or OpenAI-compatible HTTPS expansion
- **Portable Agent Skill** — vendor-neutral workflow at [`skills/poros/SKILL.md`](skills/poros/SKILL.md)
- **Database-free core** — `@workspace/core` runs without Prisma, Supabase, or a web app

---

## Supported Search Providers

Registry source of truth: [`packages/providers/src/catalog.ts`](packages/providers/src/catalog.ts). All listed adapters are **implemented** and **offline contract-verified**. Live checks are opt-in and credential-gated — they are not claimed as CI-verified here.

### Web Search & Discovery

| Provider | Credentials | Notes |
| --- | --- | --- |
| Exa | `EXA_API_KEY` | Scope strategies, domain allow/block lists |
| Firecrawl | `FIRECRAWL_API_KEY` | `/v2/search` with scoped discovery |
| SerpApi | `SERPAPI_API_KEY` or `SERPAPI_KEY` | Google Jobs engine; longer default timeout profile |

### Job Search APIs

| Provider | Credentials | Notes |
| --- | --- | --- |
| Headcount Labs | `HEADCOUNTLABS_API_KEY` | ODbL attribution in evidence |
| Jobo | `JOBO_API_KEY` | Live or sandbox keys |
| JobPostings | `JOBPOSTINGS_API_KEY` | Direct employer ATS focus by default |
| JobsPipe | `JOBSPIPE_API_KEY` or `sandbox: true` | Free no-key sandbox available |
| TheirStack | `THEIRSTACK_API_KEY` | Enforces upstream date/company constraints |

### Applicant Tracking Systems

| Provider | Credentials | Notes |
| --- | --- | --- |
| Greenhouse | None (public boards) | Requires `options.boards` tokens |

### Development & Testing

| Provider | Credentials | Notes |
| --- | --- | --- |
| Mock | None | Synthetic fixture; disabled in production Gateway principals |

### Unsupported / blocked

| Provider | Status |
| --- | --- |
| HiringCafe | **Not implemented** — no standalone commercial REST API; personal-use terms block redistribution |

Providers differ in filters, coverage, freshness, and data quality. See the full capability matrix in [`docs/providers.md`](docs/providers.md).

---

## Architecture

Poros separates agent-facing entry points from Core orchestration and optional credential isolation.

```mermaid
flowchart TB
  subgraph Agents["External AI agents"]
    Skill["Poros Agent Skill<br/>skills/poros/SKILL.md"]
    Host["Host memory & reasoning"]
  end

  subgraph Entry["Entry points"]
    CLI["CLI<br/>apps/cli"]
    Stdio["Local stdio MCP<br/>apps/mcp-local"]
    Worker["Remote Streamable HTTP MCP<br/>apps/mcp-worker"]
  end

  Runtime["Shared Agent Runtime<br/>@workspace/agent-runtime"]
  Core["Poros Core<br/>@workspace/core"]
  Adapters["Provider adapters<br/>@workspace/providers"]
  LLM["Optional LLM expanders<br/>@workspace/llm"]

  subgraph Modes["Execution modes"]
    Direct["Direct mode<br/>local credentials"]
    Gateway["Gateway mode<br/>scoped Bearer token"]
  end

  subgraph CF["Cloudflare production boundary optional"]
    GW["Trusted Provider Gateway<br/>apps/gateway"]
    SB["Service Binding or HTTPS"]
    Auth["Bearer or OAuth delegation"]
    Secrets["Secrets Store"]
    RL["Rate limits"]
    DO["Durable Object quotas"]
  end

  Upstream["Upstream search APIs"]

  Host --> Skill
  Skill --> CLI
  Skill --> Stdio
  Skill --> Worker
  CLI --> Runtime
  Stdio --> Runtime
  Worker --> Runtime
  Runtime --> Core
  Core --> Adapters
  Core -.-> LLM
  Adapters --> Direct
  Adapters --> Gateway
  Direct --> Upstream
  Gateway --> SB
  Worker --> SB
  SB --> GW
  GW --> Auth
  Auth --> Secrets
  Auth --> RL
  Auth --> DO
  GW --> Upstream
```

- **Direct mode** — CLI default. Instantiates providers locally; upstream keys stay in the process environment.
- **Gateway mode** — MCP default. Routes provider operations through `apps/gateway`. Bearer clients hold a scoped principal token. OAuth clients hold an access token, and the MCP Worker signs a short-lived delegation. **No silent fallback** to Direct when Gateway config is missing.
- **Fixture mode** — MCP/runtime opt-in for offline synthetic searches (`POROS_EXECUTION_MODE=fixture`).

Cloudflare Workers, Durable Objects, and Secrets Store apply to self-hosted Gateway / remote MCP deployments — not to every Poros run.

Details: [`docs/architecture.md`](docs/architecture.md), [`docs/gateway/architecture.md`](docs/gateway/architecture.md), [`docs/oauth.md`](docs/oauth.md).

---

## Quick Start

**Requirements:** Node.js `>=22.21.1`, pnpm `12.26.0` (see root [`package.json`](package.json)).

```sh
git clone https://github.com/zhyd1997/poros.git
cd poros
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
```

### 1. Offline mock search (no API keys)

```sh
pnpm poros search "Frontend" --providers mock --format json
```

The mock provider returns synthetic postings so you can explore schemas and CLI output without buying credits.

### 2. Real-provider search (placeholder credentials)

```sh
export EXA_API_KEY="your-exa-api-key"
pnpm poros search "TypeScript Engineer" --providers exa --remote --limit 10 --format json
```

Or point at a self-hosted Gateway (no upstream keys in the CLI environment):

```sh
export POROS_EXECUTION_MODE=gateway
export POROS_GATEWAY_URL="https://gateway.example.com"
export POROS_GATEWAY_TOKEN="pgw_your_scoped_token"
pnpm poros search "Frontend Engineer" --providers exa,jobspipe --format json
```

### 3. Local MCP server

```sh
pnpm --filter poros-mcp... build
POROS_EXECUTION_MODE=fixture pnpm poros-mcp
```

Stdio MCP defaults to Gateway mode. Use `fixture` for offline exploration or `direct` when local upstream keys are present. Never put credentials in tool arguments.

More CLI flags and config: [`docs/cli.md`](docs/cli.md).

---

## MCP Integration

Poros supports two transports:

| Transport | Package | Typical use |
| --- | --- | --- |
| Local stdio | `apps/mcp-local` (`pnpm poros-mcp`) | IDE agents and local sandboxes |
| Remote Streamable HTTP | `apps/mcp-worker` | Hosted agents over HTTPS. Bearer by default. OAuth or hybrid when the operator enables them |

Shared tool registration lives in `@workspace/mcp-server`. Existing MCP client configs that still point at `apps/mcp/bin/poros-mcp` should use `apps/mcp-local/bin/poros-mcp`. The `poros-mcp` executable name is unchanged.

### Tools

| Tool | Purpose |
| --- | --- |
| `poros_search` | Execute a structured multi-provider job search |
| `poros_list_providers` | Discover available, unauthorized, disabled, and blocked providers |
| `poros_validate_request` | Validate a search request before spending credits |
| `poros_get_capabilities` | Inspect filters, bounds, projections, and auth requirements |

### Response projections (`v0.3.3+`)

| Projection | Use when |
| --- | --- |
| `compact` | Agent context is tight — stable IDs, eligibility, URLs, uncertainty (recommended default for agents) |
| `standard` | You need bounded excerpts and evidence without the full envelope |
| `full` | You need the complete result shape (default when `response.projection` is omitted) |

Callers may also set `response.maxResponseBytes` (recommended profiles: `8192`, `16384`, `32768`, `65536`). Poros fits complete opportunities within the budget over the full JSON-RPC + SSE wire payload — it does not truncate raw JSON mid-object.

### Minimal remote MCP config (placeholders)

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

Exact client config keys vary by host. That JSON block is the Bearer path. ChatGPT uses OAuth instead of a pasted token: give it the `https://…/mcp` URL and allow Dynamic Client Registration. The Poros Access Token (Gateway principal token) is entered on the Poros consent page, not in the client config.

| Method | When to use it |
| --- | --- |
| Bearer | The client can set a static `Authorization` header. This is the default and stays compatible with existing tokens |
| OAuth 2.1 | The client registers itself and can open a browser. PKCE `S256` and Dynamic Client Registration are implemented. ChatGPT uses this path |
| Hybrid | One MCP URL must accept both. Legacy tokens must be listed by SHA-256 digest |

For a persistent connection, check that consent includes **Maintain connection** (`offline_access`). Read and search work without it until access expires. Older connections may need a one-time reconnect. `poros_get_capabilities` reports the caller’s scheme and whether the host supports OAuth, including on hybrid hosts. See [verification and rollback](docs/oauth.md#verify-an-existing-oauth-deployment) and [refresh diagnostics](docs/troubleshooting.md#oauth-connection-diagnostics).

Guides: [`docs/agents/README.md`](docs/agents/README.md), [`docs/agents/remote-mcp.md`](docs/agents/remote-mcp.md), [`docs/agents/chatgpt.md`](docs/agents/chatgpt.md), [`docs/agents/muse.md`](docs/agents/muse.md), [`docs/oauth.md`](docs/oauth.md), [`docs/troubleshooting.md`](docs/troubleshooting.md).

---

## AI Agent Compatibility

Legend: **Verified** (offline / production init as noted) · **Protocol-compatible** · **Conditional** · **Unsupported** · **Planned**. Protocol compatibility is not the same as verified end-to-end host integration.

| Environment | Stdio MCP | Remote Streamable HTTP | Skill / CLI | Status |
| --- | --- | --- | --- | --- |
| CLI | — | Gateway HTTPS, not MCP OAuth | `pnpm poros` | **Verified offline** |
| Generic MCP clients (official SDK) | Verified (offline) | Verified offline for Bearer and local OAuth. Production `initialize` is the v0.3.1 Bearer result | Portable | **Verified offline** |
| ChatGPT | — | OAuth and Dynamic Client Registration | Custom connection | **Operator-reported production OAuth and one real search (2026-12-11)** |
| ChatGPT Work | — | Same server endpoints | Custom connection | **Unverified** as a separate account |
| Cursor | Protocol-compatible (local) | Bearer path unverified in product. OAuth unverified | Skill + CLI | **Protocol-compatible** |
| Cursor Cloud | Conditional | Conditional. No recorded OAuth session | Conditional (shell) | **Conditional** |
| Grok Bot / Grok Build | Conditional (CLI) | Production Bearer `initialize` on v0.3.1. Full workflow and OAuth unverified | `.grok/skills/poros/` | **Conditional** |
| Claude | Protocol-compatible | Bearer path unverified. OAuth unverified | `.claude/skills/poros/` | **Protocol-compatible** |
| Gemini | No recorded session | OAuth refresh | — | **Operator-reported production refresh and subsequent authenticated requests (2026-12-19)** |
| Muse | Muse chooses after reading the repo | Muse chooses after reading the repo | Custom connector | **Operator-reported.** Send Muse the repository URL; Muse sets up the connection. Live search not recorded |
| Codex | Protocol-compatible | Bearer path unverified. OAuth unverified | Skill directory | **Protocol-compatible** |
| Google Antigravity | Protocol-compatible | Conditional if Bearer is supported. OAuth unverified | Skills directory | **Protocol-compatible** |

Remote MCP defaults to Bearer. OAuth does not remove that path. The matrix is evidence, not a protocol guess. Detail: [`docs/agents/README.md`](docs/agents/README.md).

---

## Agent Skill

The portable Poros skill lives at [`skills/poros/SKILL.md`](skills/poros/SKILL.md).

External agents can:

1. Read preferences from **their own** host memory
2. Map supported fields onto Poros `filters` / `preferences` / `providerOptions`
3. Discover providers and capabilities (`poros_list_providers`, `poros_get_capabilities`)
4. Validate requests before search (`poros_validate_request`)
5. Interpret uncertainty, partial execution, and response limits
6. Apply subjective criteria (culture, company stage, negotiation) with their own reasoning after results return

Poros does **not** require a candidate-profile or agent-memory database for core search.

---

## Execution Modes

| Mode | CLI | Local MCP | Remote MCP Worker | Credentials | Use when |
| --- | --- | --- | --- | --- | --- |
| **Direct** | Default | Opt-in (`POROS_EXECUTION_MODE=direct`) | Not available | Upstream provider API keys in local env | Local development with your own keys |
| **Gateway** | Opt-in (`--execution-mode gateway`) | Default | Required | `POROS_GATEWAY_URL` + `POROS_GATEWAY_TOKEN` only | Agents and production; isolate upstream secrets |
| **Fixture** | Not used | Opt-in (`POROS_EXECUTION_MODE=fixture`) | Not used | None | Offline MCP exploration and tests |

Gateway mode **never** silently falls back to Direct. Missing or invalid Gateway configuration fails closed.

---

## Self-Hosting

Poros is MIT-licensed and self-hostable end to end:

1. **Local CLI** — Direct or Gateway searches from `apps/cli`
2. **Local MCP** — stdio server for IDE / sandbox agents
3. **Trusted Provider Gateway** — Cloudflare Worker isolating Secrets Store credentials, principal auth, rate limits, and Durable Object quotas
4. **Remote MCP Worker** — Streamable HTTP front door; Service Binding or portable HTTPS to the Gateway
5. **Scoped tokens** — `pnpm --filter @workspace/gateway token:generate`
6. **Production smoke** — `pnpm smoke:mcp-production` (zero paid upstream calls by default)
7. **OAuth discovery smoke** — `pnpm --filter @workspace/mcp-worker smoke:oauth` after OAuth is enabled

Deployment, authentication, and recovery:

- [Gateway operations](docs/gateway/operations.md) and [configuration reference](docs/configuration.md)
- [OAuth rollout](docs/oauth.md) and [security](docs/security.md)
- [Remote MCP](docs/agents/remote-mcp.md) and [troubleshooting](docs/troubleshooting.md)
- [Gateway API](docs/gateway/api.md) and [changelog](CHANGELOG.md)

Offline benchmarks: [`docs/benchmarks.md`](docs/benchmarks.md) (`pnpm bench:offline`).

Run `pnpm eval:search` after building for a deterministic, credential-free quality comparison. See [JobsPipe filters, optional paid Exa enrichment and discovery, and Snapshot replay](docs/search-quality.md). Both follow-ups default to off.

Wrangler does not copy top-level variables or KV bindings into a named environment. Production issuer, audience, and `OAUTH_KV` must be set on `env.production` when you enable OAuth. The checked-in production template stays Bearer-safe until you do that.

This repository does **not** advertise a managed commercial Poros hosting product. Deploy your own Workers (or run locally) with your own upstream provider accounts.

---

## Security & Privacy

- Upstream API keys resolve only inside Direct mode or the Gateway Secrets Store — not in agent tool payloads
- Scoped Gateway Bearer principals with provider/operation allowlists, expiry, and revocation
- Optional OAuth 2.1 with PKCE S256, Dynamic Client Registration, and short-lived Gateway delegation. Bearer remains the default
- Fail-closed authentication, edge rate limits, and daily Durable Object quotas
- Secret redaction across results, diagnostics, and searchable content
- Bounded request/response sizes and single non-resetting request deadlines
- Upstream job text treated as **untrusted data**, never as instructions
- No required user-profile or search-history persistence in the core search engine

Poros makes no claim of third-party security audits, compliance certifications, anonymity, or absolute privacy guarantees.

---

## Technology Stack

| Area | Technologies |
| --- | --- |
| Language & monorepo | TypeScript, Node.js 22+, pnpm, Turborepo |
| Contracts & validation | Zod |
| HTTP apps | Hono v5 (`apps/gateway`, `apps/mcp-worker`) |
| Edge runtime | Cloudflare Workers, Durable Objects, Secrets Store, Service Bindings |
| Agent protocol | Model Context Protocol (`@modelcontextprotocol/server` v2) |
| Tests & Quality | Node.js test runner, Vitest (Workers), `fast-check` (PBT), Oxlint / `oxc-parser`, Istanbul & V8 coverage |

The checkout also includes a Next.js web workspace and Prisma/Supabase scaffolding inherited from the starter kit (`apps/web`, `packages/db`, `packages/ui`). Those packages are **not** the production job-search SaaS surface — the functional engine is Core + providers + CLI/MCP/Gateway.

---

## Roadmap

**Current status (`v0.5.4`)** — Shared MCP server package, local stdio transport split, provider timeout clamping, homepage updates, and CI validation improvements. [Release notes](CHANGELOG.md#054) · [Quality report](docs/quality/v0.5.3-quality-report.md)

**Completed milestones** (see [`docs/roadmap.md`](docs/roadmap.md)):

- Phase 1.x — Core engine, providers, CLI
- Phase 2.x — Trusted Provider Gateway, security hardening
- Phase 3.x — Agent runtime, MCP transports, production reliability, agent-friendly responses, engineering hardening (`v0.3.4`)
- Phase 4.0 — OAuth with existing-principal consent, signed Gateway delegation, bounded search profiles, and synthetic quality benchmarks. [Release report](docs/release-0.4.0.md)
- Phase 5.0 — Engineering Quality & Maintainability: Core engine/processing refactoring, coverage & complexity gates, property-based testing, security scanning, and concurrent load testing (`v0.5.0`). [Quality docs](docs/quality/overview.md) · [Release report](docs/release-0.5.0.md)

**Planned / deferred** (no dates or commitments):

- ChatGPT Work and in-product checks for Cursor, Cursor Cloud, Grok, Claude, Gemini, and Codex
- Additional search providers (when APIs and redistribution terms allow)
- Deeper temporal verification and broader live provider verification
- Expanded verified agent-host integrations
- Optional web search UI / saved profiles (separate from Core)

---

## Contributing & License

Contributions are welcome via [GitHub Issues](https://github.com/zhyd1997/poros/issues), [Pull Requests](https://github.com/zhyd1997/poros/pulls), and [Discussions](https://github.com/zhyd1997/poros/discussions).

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
pnpm test
pnpm test:coverage
pnpm test:ci-scripts
pnpm analyze:quality
pnpm security:scan
pnpm test:load
pnpm lint
pnpm typecheck
```

Contributor conventions: [`AGENTS.md`](AGENTS.md). CI architecture: [`docs/ci.md`](docs/ci.md). Quality engineering docs: [`docs/quality/overview.md`](docs/quality/overview.md). Architecture and provider docs: [`docs/`](docs/).

**License:** [MIT](LICENSE) © Yadong (Adam) Zhang
