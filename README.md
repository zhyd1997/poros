# Poros

Poros (πόρος, “a way forward”) is an extensible, agent-agnostic, multi-provider job search engine for Node.js (`v0.1.0`). Run it from the terminal or embed `@workspace/core` in another application. Results preserve source provenance, distinguish confirmed facts from inferred or unknown metadata, and report per-provider execution status and usage. Local searches require no database, web server, or LLM key.

## First search

Use Node.js 22.21.1 or newer and pnpm 12.26.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
pnpm poros search "Frontend" --providers mock --format json
```

The mock returns two synthetic postings. To search real sources, enable one or more built-in providers (`exa`, `firecrawl`, `greenhouse`, `headcount-labs`, `jobo`, `jobpostings`, `jobspipe`, `serpapi`, `theirstack`) and supply runtime credentials or board configuration. [Provider setup and capability matrix](docs/providers.md)

## Use Poros

- Check CLI version, providers, and config offline with `pnpm poros --version`, `pnpm poros providers list`, and `pnpm poros config validate --config search.json`. [CLI commands, configuration, and exit codes](docs/cli.md)
- Register adapters and optional query expanders (`mock` or `openai-compatible`) in a host application and call `SearchEngine.search` for the versioned result envelope. [Architecture, schemas, and execution policies](docs/architecture.md)
- Run `pnpm --filter poros-cli... test`, `pnpm --filter poros-cli... lint`, and `pnpm --filter poros-cli... typecheck` (or workspace `pnpm test`, `pnpm lint`, `pnpm typecheck`). Default tests are offline and use synthetic fixtures and mocked transports. [Contributor guide](AGENTS.md)
- Review completed Phase 1 milestones, known limitations, and the Phase 2 trusted Gateway roadmap. [Roadmap](docs/roadmap.md)

The existing VeloKit web workspace contains the Next.js application, shared UI, and Prisma/Supabase scaffolding. Run `pnpm dev` for web development. [Web setup](apps/web/README.md)
