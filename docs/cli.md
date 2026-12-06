# Poros CLI

From the repository root, run `pnpm install --frozen-lockfile` and `pnpm --filter poros-cli... build`. This builds the CLI and its search dependencies. For an offline smoke test, run:

```sh
pnpm poros search "Frontend" --providers mock --format json
```

Use `pnpm poros` in the checkout. To run from another directory, invoke `/absolute/path/to/poros/apps/cli/bin/poros` or add that bin directory to your PATH and run `poros`. The workspace package declares the executable name `poros` for package-manager linking.

## Commands

| Command                                      | Behavior                                                                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `poros --help`                               | Print usage and available flags.                                                                                        |
| `poros providers list`                       | Show built-in providers, capabilities, enablement, and credential presence.                                             |
| `poros config validate --config search.json` | Validate a file, including adapter options, offline. A config may omit the query for callers to provide at search time. |
| `poros search [query]`                       | Run one search. A positional query overrides the file query. Quote multiword queries.                                   |

```sh
poros search "React frontend engineer" --since 48h
poros search "Next.js developer" --remote --format json
poros search "TypeScript engineer" --providers exa
poros search --config ./search.json --format json
```

Use `--providers exa,greenhouse` to override provider enablement for one search. Without an override, the CLI uses entries explicitly marked `enabled: true`. A fresh checkout has no enabled providers. Enable the mock explicitly for fixture data. Exa reads `EXA_API_KEY` from the process environment. Greenhouse requires at least one configured public board token.

## Configuration

Pass `--config FILE` or place `poros.json` in the working directory. Flags take precedence over file values, which take precedence over engine defaults. A minimal file for a public employer board looks like this:

```json
{
  "schemaVersion": 1,
  "request": { "query": "Frontend Engineer" },
  "providers": {
    "greenhouse": {
      "enabled": true,
      "options": { "boards": ["your-board-token"] }
    }
  },
  "execution": { "maxResults": 10, "providerBudgets": { "greenhouse": 2 } }
}
```

- `request.filters` accepts locations, employment types, remote eligibility, language, included/excluded keywords, and publication bounds under `locations`, `employmentTypes`, `remote`, `language`, `includeKeywords`, `excludeKeywords`, `publishedFrom`, and `publishedUntil`. Dates are ISO timestamps with an offset. `--since 48h` sets the lower bound relative to invocation time. Use a positive integer with `m`, `h`, or `d`. `--remote` requires confirmed eligibility. Records with missing evidence fail the corresponding hard filter.
- `request.preferences` accepts `skills`, `employmentTypes`, `locations`, `remote`, `timezones`, `seniority`, and `preferRecent` for ranking.
- `execution` accepts `concurrency`, `maxResults`, `timeoutMs`, `deadlineMs`, `retries`, `requestBudget`, and per-provider `providerBudgets`. `--limit N` overrides `maxResults`.
- `providers` supports `exa`, `greenhouse`, and `mock`. Exa takes empty options, Greenhouse takes `boards`, and the mock accepts a positive `pageSize`.
- To exercise optional query expansion, set `"llm": {"provider":"mock","model":"demo","queries":["UI Engineer"]}`. Omit the section for deterministic search. Provider credentials belong in the runtime environment.

## Output and exit codes

Human output includes job titles, sources, scores, and links. With `--format json`, stdout contains one versioned document. Search returns the core result with `opportunities`, `metadata`, and `errors`. Each opportunity records its source providers, including `mock` for fixtures. Invocation errors return `schemaVersion` and an `error` object. Diagnostics go to stderr.

| Code | Meaning                                                                |
| ---- | ---------------------------------------------------------------------- |
| 0    | Command succeeded, including complete searches with zero matches.      |
| 2    | Invalid arguments, provider selection, or configuration.               |
| 3    | Partial search. Inspect provider outcomes and retained opportunities.  |
| 4    | Search failed. Inspect diagnostics for credentials or upstream errors. |
| 130  | Interrupted by SIGINT. Active searches receive cancellation.           |

Run `pnpm exec turbo test --filter=poros-cli...` for the CLI process tests and dependency tests. All default tests use local fixtures or mocked transports.
