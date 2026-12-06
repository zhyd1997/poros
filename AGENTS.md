# Repository Guidelines

## Project Structure

Poros is a pnpm workspace managed by Turborepo. Put domain schemas, scheduling, filtering, and ranking in `packages/core`. Keep upstream HTTP contracts in `packages/providers` and model implementations in `packages/llm`. Both packages depend on core contracts. Use `apps/cli` to select adapters, load configuration, and render results. Keep core independent of adapters, credentials, the CLI, and the web and database workspaces.

Put Next.js routes and server actions in `apps/web/app/`, feature components in `apps/web/modules/`, and static assets in `apps/web/public/`. Use `packages/ui/src/` for shared components and styles, `packages/db/` for Prisma and Supabase assets, and `packages/typescript-config/` for shared compiler settings.

## Development and Testing

Use Node.js 22.21.1 or newer and pnpm 12.26.0. Run commands from the repository root.

| Command                            | Purpose                                                       |
| ---------------------------------- | ------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`   | Install pinned workspace dependencies.                        |
| `pnpm --filter poros-cli... build` | Build the standalone CLI and search libraries.                |
| `pnpm test`                        | Run offline Node test suites, including CLI subprocess tests. |
| `pnpm lint` / `pnpm typecheck`     | Run workspace static checks.                                  |
| `pnpm build` / `pnpm dev`          | Build the workspace or start web development.                 |

Use `test/*.test.mjs` for tests against the public package exports. Inject clocks and transports for timing and HTTP tests. Keep live checks explicit. Use synthetic records and placeholder credentials in fixtures. For authentication changes, exercise `/private` signed in and signed out.

## Coding Style

Use strict TypeScript, two-space indentation, and the repository’s Oxfmt configuration. Use package exports for cross-workspace imports. Name React components in PascalCase and their files in kebab-case, such as `submit-button.tsx`. Husky formats staged TypeScript files.

## Commits and Pull Requests

Use Conventional Commits with short imperative subjects and timestamped feature branch names. Describe behavior changes and verification in pull requests. Link related issues and include screenshots for visible UI changes. Include `pnpm-lock.yaml` when dependencies change.
