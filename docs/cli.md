# Poros CLI

From the repository root, run `pnpm install --frozen-lockfile` and `pnpm --filter poros-cli... build`. This builds the CLI and its search dependencies without a database or web server. For an offline smoke test:

```sh
pnpm poros search "Frontend" --providers mock --format json
```

Use `pnpm poros` in the checkout, or invoke `/absolute/path/to/poros/apps/cli/bin/poros` (or add that `bin` directory to `PATH`) to run `poros` from any working directory.

## Commands

| Command                                      | Behavior                                                                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `poros --help` / `-h`                        | Print usage and available flags.                                                                                  |
| `poros version` / `--version` / `-v`         | Print the Poros CLI version (`{ schemaVersion: 1, version }` with `--format json`).                               |
| `poros providers list`                       | Show all built-in providers, categories, capabilities, enablement, and runtime credential readiness.              |
| `poros config validate --config search.json` | Validate configuration, provider options, and LLM options offline. Query may be omitted for search-time override. |
| `poros search [query]`                       | Execute one search. A positional query overrides the file query. Quote multiword queries.                         |

```sh
poros search "Frontend Engineer" --providers mock
poros search "React Developer" --since 48h --providers jobspipe
poros search "TypeScript Engineer" --remote --include-unknown --providers exa,greenhouse
poros search "Full-Stack Engineer" --employment-type contract,freelance --visa-sponsorship --providers jobo
poros search --config ./search.json --format json
```

### Search flags

- `--config FILE`: Load JSON configuration (defaults to `./poros.json` if present).
- `--execution-mode direct|gateway`: Select execution mode (overrides `POROS_EXECUTION_MODE`; defaults to `direct`).
- `--format human|json`: Output format (default `human`; JSON writes one versioned document to stdout).
- `--providers IDS`: Comma-separated provider IDs overriding file enablement for this run.
- `--since DURATION`: Require `publishedAt` within `Nm`, `Nh`, or `Nd` of invocation time.
- `--remote`: Require confirmed remote eligibility (or mark unknowns `uncertain` with `--include-unknown`).
- `--location VALUE`: Comma-separated location filter.
- `--employment-type TYPES`: Comma-separated types (`full-time`, `part-time`, `contract`, `internship`, `temporary`, `freelance`, `contract-to-hire`, `paid-open-source`).
- `--visa-sponsorship`: Require visa sponsorship.
- `--include-unknown`: Switch `filters.unknownPolicy` from `"strict"` to `"include"` so candidates with unknown, conflicting, or inferred eligibility are retained and explicitly tagged `uncertain`.
- `--confirmed-only`: Switch `filters.unknownPolicy` to `"confirmed-only"` so only confirmed filter matches pass (excluding inferred matches as well as unknown/conflicting fields).
- `--limit N`: Override `execution.maxResults` (final returned opportunities).
- `--max-candidates N`: Override `execution.maxCandidates` (bounded candidate pool across providers before final ranking).
- `--page-size N`: Override `execution.providerPageSize` (per-page limit requested from each provider).

## Execution modes (Direct vs. Gateway)

Poros CLI supports two explicit execution modes with precedence `--execution-mode` > `POROS_EXECUTION_MODE` > `direct`:

- **`direct` (default)**: Instantiates providers locally and resolves upstream provider API keys from local environment variables.
- **`gateway`**: Routes provider operations through a trusted Poros Gateway (`apps/gateway`). Requires **no** upstream provider API keys in the CLI environment:
  - `POROS_EXECUTION_MODE=gateway`
  - `POROS_GATEWAY_URL=https://gateway.example.com` (HTTPS required for all non-local hosts; loopback HTTP requires explicit `POROS_GATEWAY_ALLOW_INSECURE_LOCAL=true`)
  - `POROS_GATEWAY_TOKEN=<token>` (never stored in `poros.json`, never printed in logs or stdout)

Gateway mode **never** silently falls back to direct execution. Missing or invalid Gateway configuration exits with code `2`; unreachable or rejecting Gateways surface normalized provider failures (exit code `3` or `4`). While the CLI preserves `direct` as its default mode and enforces full Core `EXECUTION_LIMITS` without hosted MCP byte-ceiling clamping for local terminal workloads, the MCP servers (`apps/mcp-local`, `apps/mcp-worker`) default to `gateway` mode and enforce stricter hosted execution bounds. Both surfaces share runtime assembly, Core search invocation (`executeAssembledSearch`), secret redaction, and diagnostics via `@workspace/agent-runtime`. See [Gateway Operations](gateway/operations.md), [Gateway API](gateway/api.md), and [External Agent Integrations](agents/README.md).

## Configuration

Flags take precedence over environment/file values, which take precedence over engine defaults. Credentials NEVER belong in `poros.json`; supply them through the runtime environment.

```json
{
  "schemaVersion": 1,
  "request": {
    "query": "Frontend Engineer",
    "filters": {
      "remote": true,
      "unknownPolicy": "strict"
    },
    "preferences": {
      "skills": ["TypeScript", "React"],
      "preferRecent": true,
      "preferQueryRelevance": true,
      "weights": { "skills": 3, "recency": 2, "queryRelevance": 1 }
    }
  },
  "providers": {
    "exa": {
      "enabled": true,
      "options": {
        "scopeStrategy": "per-scope",
        "scopes": [
          "ats",
          "career-sites",
          "job-boards",
          "community",
          "open-source"
        ]
      }
    },
    "greenhouse": {
      "enabled": true,
      "options": { "boards": ["your-board-token"] }
    },
    "jobspipe": {
      "enabled": true
    }
  },
  "execution": {
    "maxResults": 10,
    "maxCandidates": 60,
    "providerPageSize": 25,
    "totalRequestBudget": 9,
    "providerBudgets": { "exa": 5, "greenhouse": 2, "jobspipe": 2 }
  }
}
```

- `providers` accepts any built-in provider ID from `poros providers list` (`exa`, `firecrawl`, `greenhouse`, `headcount-labs`, `jobo`, `jobpostings`, `jobspipe`, `mock`, `serpapi`, `thejobsapi`, `theirstack`).
- For `exa` and `firecrawl`, `options.scopeStrategy` defaults to `"combined"` (one upstream request per query variant). Set `"scopeStrategy": "per-scope"` to give each configured scope an independent bounded request, and explicitly set `execution.requestBudget` or `execution.providerBudgets.<id>` (and `execution.totalRequestBudget` if configured) large enough to cover the number of scopes you want executed. Under the default `requestBudget: 3`, configuring 5 scopes executes 3 and reports the remaining 2 as skipped (`budget`).
- `execution` accepts `concurrency`, `maxResults`, `maxCandidates`, `providerPageSize`, `maxCandidatesPerProvider`, `timeoutMs`, `deadlineMs`, `retries`, `retryJitterRatio`, `requestBudget`, `totalRequestBudget`, and `providerBudgets`.
- `llm` (optional) supports either deterministic fixtures or an OpenAI-compatible HTTPS endpoint:
  - Mock: `{"provider": "mock", "model": "demo", "queries": ["UI Engineer"]}`
  - OpenAI-compatible: `{"provider": "openai-compatible", "model": "gpt-4o-mini", "options": {"baseUrl": "https://api.openai.com/v1", "credentialEnvVar": "OPENAI_API_KEY"}}` (supply `OPENAI_API_KEY` in the runtime environment).

### Named execution profiles

Set the top-level `profile` property in a version 1 config to `quick`, `standard`, or `deep`. For example, the following direct-mode fixture search requires no provider credentials.

```json
{"schemaVersion":1,"profile":"quick","providers":{"mock":{"enabled":true}}}
```

Run `pnpm poros search "Frontend Engineer" --config poros.json --format json`. The CLI selects enabled providers up to the preset's fan-out. Gateway mode also intersects that selection with the current principal's available search providers and requires the profile in its capabilities. Explicit provider, retry, request-budget and result overrides must fit the preset. Omitting the profile uses the existing CLI defaults. [Preset comparison](benchmarks.md)

### The Jobs API in Direct mode

**Try with free sample jobs.** Save this as `preview.json` and run `poros search --config preview.json --format json`. No login or key is required. The shared preview searches 500 US jobs refreshed daily at midnight UTC. Use a title of up to 100 characters.

```json
{
  "schemaVersion": 1,
  "request": { "query": "engineer" },
  "providers": { "thejobsapi": { "enabled": true, "options": { "sandbox": true } } }
}
```

**Connect your account.** Set `THEJOBSAPI_KEY` in your environment and replace `"sandbox": true` with `"country": "US"`. Choose US, GB, CA, AU or DE according to your plan. Account requests use your quota. The preview ignores the key even when set.

## Output and exit codes

With `--format json`, stdout contains exactly one versioned JSON document (`schemaVersion: 1`) suitable for subprocess consumption by external agents. Providers with execution plans report additive fields (`strategy`, `plannedUnits`, `executedUnits`, `skippedUnits`, `configuredScopes`, and per-scope `scopes[]`) on `metadata.providers[]`. In human mode, stdout summarizes combined vs per-scope coverage, skipped scopes, and failed scopes. Diagnostics and scope-tagged warnings always go to stderr.

| Code | Meaning                                                                                                                                   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Command succeeded, including complete searches with zero matches.                                                                         |
| 2    | Invalid arguments, provider selection, or configuration.                                                                                  |
| 3    | Partial search (including budget-limited skipped scopes or partial scope failures). Inspect provider outcomes and retained opportunities. |
| 4    | Search failed. Inspect diagnostics for credentials or upstream errors.                                                                    |
| 130  | Interrupted by SIGINT. Active searches receive cancellation.                                                                              |

Run `pnpm --filter poros-cli... test` for the CLI subprocess tests and all search library tests offline.

## Optional search quality settings

Save this as `search.json` and run `pnpm poros config validate --config search.json` offline. Running `pnpm poros search --config search.json --format json` can spend credits.

```json
{
  "schemaVersion": 1,
  "request": { "query": "Software Engineer", "filters": { "locations": ["Singapore"] } },
  "providers": {
    "jobspipe": { "enabled": true, "options": { "countryCodes": ["SG"], "includeTotalResults": true } },
    "exa": { "enabled": true, "options": { "enrichment": { "enabled": true, "maxCandidates": 3 } } }
  },
  "execution": { "requestBudget": 2, "totalRequestBudget": 4 }
}
```

[JobsPipe constraints and Exa discovery, costs and privacy](search-quality.md) apply equally to Direct and Gateway execution.
