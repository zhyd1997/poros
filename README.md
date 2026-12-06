# Poros

Poros (πόρος, “a way forward”) is a multi-provider job search engine for Node.js. Run it from the terminal or embed the core library in another application. Results include source links, ranking explanations, and per-provider execution status. Local searches require no database, web server, or model key.

## First search

Use Node.js 22.21.1 or newer and pnpm 12.26.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
pnpm poros search "Frontend" --providers mock --format json
```

The mock returns two synthetic postings. To search real sources, explicitly enable an adapter and supply its configuration. Greenhouse reads public employer boards. Exa takes a runtime API key and searches supported ATS sites. [Provider setup](docs/providers.md)

## Use Poros

- List providers and credential readiness with `pnpm poros providers list`. Use `pnpm poros config validate --config search.json` to check configuration offline. [CLI commands and exit codes](docs/cli.md)
- Register adapters in a host application and call `SearchEngine.search` for the same versioned result envelope. [Architecture and package boundaries](docs/architecture.md)
- Run `pnpm test`, `pnpm lint`, and `pnpm typecheck` for workspace checks. Default tests use synthetic fixtures and mocked transports. [Contributor guide](AGENTS.md)
- Review known limitations and the proposed trusted Gateway boundary before integrating a hosted agent. [Roadmap](docs/roadmap.md)

The existing VeloKit web workspace contains the Next.js application, shared UI, and Prisma/Supabase scaffolding. Run `pnpm dev` for web development. [Web setup](apps/web/README.md)
