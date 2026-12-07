# Poros

Poros (πόρος, “a way forward”) is an extensible, agent-agnostic, multi-provider job search engine (`v0.3.2`). Run it from the terminal (`apps/cli`), connect external AI agents over MCP (`apps/mcp` stdio or `apps/mcp-worker` remote Streamable HTTP), route upstream credentials through the Trusted Provider Gateway (`apps/gateway`, connected natively via Cloudflare Service Binding in production or portable HTTPS), or embed `@workspace/core` / `@workspace/agent-runtime` directly. Results preserve source provenance, distinguish confirmed facts from inferred or unknown metadata, and report per-provider execution status and usage. Local searches require no database, web server, or LLM key.

## First search

Use Node.js 22.21.1 or newer and pnpm 12.26.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
pnpm poros search "Frontend" --providers mock --format json
```

The mock returns two synthetic postings. To search real sources, enable one or more built-in providers (`exa`, `firecrawl`, `greenhouse`, `headcount-labs`, `jobo`, `jobpostings`, `jobspipe`, `serpapi`, `theirstack`) and supply runtime credentials (Direct mode) or connect to a Poros Trusted Provider Gateway (`POROS_EXECUTION_MODE=gateway`). [Provider setup and capability matrix](docs/providers.md)

## External Agents & MCP (`v0.3.2`)

Build and start the local stdio MCP server (defaults to Gateway mode; set `POROS_EXECUTION_MODE=fixture` for offline synthetic fixtures):

```sh
pnpm --filter poros-mcp... build
POROS_EXECUTION_MODE=fixture pnpm poros-mcp
```

- **Portable Agent Skill**: [`skills/poros/SKILL.md`](skills/poros/SKILL.md) (vendor-neutral instructions for host-memory request construction, provider discovery, validation, scope selection, and CLI fallback).
- **External Agent Integration Guides**: [`docs/agents/README.md`](docs/agents/README.md) (Claude Code, Codex, Cursor / Cursor Cloud Agents, Google Antigravity, Grok Bot, ChatGPT / OAuth status, and Remote Streamable HTTP MCP Worker).
- **Trusted Provider Gateway**: [`docs/gateway/architecture.md`](docs/gateway/architecture.md), [`docs/gateway/api.md`](docs/gateway/api.md), and [`docs/gateway/operations.md`](docs/gateway/operations.md).

## Use Poros

- Check CLI version, providers, and config offline with `pnpm poros --version`, `pnpm poros providers list`, and `pnpm poros config validate --config search.json`. [CLI commands, configuration, and exit codes](docs/cli.md)
- Register adapters and optional query expanders (`mock` or `openai-compatible`) in a host application and call `SearchEngine.search` for the versioned result envelope. [Architecture, schemas, and execution policies](docs/architecture.md)
- Run offline test and verification pipelines (`pnpm --filter poros-cli... test`, `pnpm --filter @workspace/gateway test`, `pnpm --filter @workspace/agent-runtime test`, `pnpm --filter poros-mcp test`, `pnpm --filter @workspace/mcp-worker test`). Default tests are offline and use synthetic fixtures and mocked transports. For operator-initiated live verification against deployed Workers, run `pnpm smoke:mcp-production` (zero paid upstream requests by default). [Contributor guide](AGENTS.md)
- Review completed Phase 1–3 milestones, known limitations, and deferred roadmap items. [Roadmap](docs/roadmap.md)

The existing VeloKit web workspace contains the Next.js application, shared UI, and Prisma/Supabase scaffolding. Run `pnpm dev` for web development. [Web setup](apps/web/README.md)
