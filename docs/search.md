# Search guide

This page describes a Poros search from the caller's point of view. Option tables and provider contracts stay in [providers](providers.md). JobsPipe constraints, Exa follow-ups, evidence details, and evaluation stay in [search quality](search-quality.md).

Poros does not guarantee that a returned listing is still open, recent, or complete. Upstream data can be stale or conflicting. Results keep uncertainty visible.

## Recommended MCP workflow

Use the four tools in this order. Discovery and validation spend no upstream search credits.

1. `poros_get_capabilities` — Poros version, filters, ranking criteria, projections, host bounds, named profiles, and authentication requirements. This tool does **not** return `principalId`.
2. `poros_list_providers` — which providers are selectable, require configuration, unauthorized, disabled, or blocked. In Gateway mode the result includes `principalId` and `allowedProfiles`.
3. `poros_validate_request` — schema, provider options, budgets, and Gateway authorization, still without a paid search.
4. `poros_search` — execute the validated request.

Never put API keys, Gateway tokens, or URLs in tool arguments. CLI users can follow the same sequence with `poros providers list`, `poros config validate`, and `poros search`. See [CLI](cli.md).

## Discover providers and capabilities

Call `poros_list_providers` and keep only IDs in `summary.selectableSearchProviders`. Skip `unauthorized`, `disabled`, and `blocked` entries. `greenhouse` needs `providerOptions.greenhouse.boards`. `mock` is for offline tests and is disabled on production Gateway principals. HiringCafe is blocked.

`poros_get_capabilities` lists supported filter keys, employment types, unknown policies, ranking modes, response projections (`compact`, `standard`, `full`), and recommended byte budgets (`8192`, `16384`, `32768`, `65536`).

Choose providers the current principal is allowed to search and that the deployment has configured. Direct mode uses local environment keys. Gateway mode uses Secrets Store bindings on the Gateway. A missing credential fails that provider; other providers can still return partial results.

## Hard filters and soft preferences

`filters` are eligibility constraints. A confirmed mismatch is excluded. `preferences` only change ranking.

| Kind | Fields |
| --- | --- |
| Hard filters | `locations`, `geoRestrictions`, `employmentTypes`, `remote`, `visaSponsorship`, `language`, `includeKeywords`, `excludeKeywords`, `publishedFrom`, `publishedUntil`, `unknownPolicy` |
| Soft preferences | `skills`, `employmentTypes`, `locations`, `geoRestrictions`, `remote`, `visaSponsorship`, `timezones`, `workingHourOverlap`, `seniority`, `prefer*` flags, `weights` |

Generic filters apply across providers. Provider-specific options belong in MCP `providerOptions.<id>` or CLI `providers.<id>.options`. Poros does not copy preferences or free-form locations into those options.

`filters.locations` matches job location text. `filters.geoRestrictions` matches hiring eligibility jurisdictions. A location such as `Singapore` or `Remote` does not prove that a candidate in mainland China can be hired. Use `geoRestrictions: ["CN"]` when hiring eligibility is the requirement, and treat unknown or inferred geography as uncertain.

`filters.remote: true` requires remote eligibility evidence. Office location, APAC, or a UTC+8 timezone alone does not establish remote hiring eligibility.

`filters.visaSponsorship: true` keeps listings with sponsorship evidence. Unknown sponsorship follows `unknownPolicy`.

Employment types are `full-time`, `part-time`, `contract`, `temporary`, `internship`, `freelance`, `contract-to-hire`, and `paid-open-source`. JobsPipe accepts `temporary` and `internship` plus `full-time`, `part-time`, and `contract`. A mixed list that contains an unsupported value stays entirely local for that provider.

## Unknown policy and conditional upstream filters

`unknownPolicy` defaults to `strict`.

| Policy | Confirmed match | Inferred match | Unknown or conflicting |
| --- | --- | --- | --- |
| `strict` | Include as `confirmed` | Include as `uncertain` | Exclude |
| `confirmed-only` | Include as `confirmed` | Exclude | Exclude |
| `include` | Include as `confirmed` | Include as `uncertain` | Include as `uncertain` |

Some providers support `publishedFrom` / `publishedUntil` upstream only when dropping unknown dates is acceptable. Those filters are `conditional-upstream` on `jobo`, `jobspipe`, `theirstack`, `headcount-labs`, and `jobpostings`. Under `include`, Poros withholds them from the upstream request and evaluates dates locally so unknown-date rows are not discarded by the vendor. `poros_validate_request` reports that as `withheldForRecallFilters`.

TheirStack still requires a date window or `companyDomains` upstream. Inclusive unknown-date search on TheirStack remains subject to that vendor constraint unless `companyDomains` is set.

## Publication windows

`publishedFrom` and `publishedUntil` are ISO-8601 timestamps with an offset. Compute them at request time. For a 48-hour window ending now:

```js
const publishedUntil = new Date().toISOString();
const publishedFrom = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
```

CLI `--since 48h` does the same relative calculation. Date-only publication values keep a UTC day interval. Partial overlap with the requested window is uncertain, not a confirmed match. Optional public-page verification (`verification.enabled`) is off by default.

## Profiles, omitted profile, and host limits

Named profiles:

| Profile | Providers | Total request budget | Retries | Max results | Default projection |
| --- | ---: | ---: | ---: | ---: | --- |
| `quick` | 1 | 1 | 0 | 10 | `compact` |
| `standard` | 3 | 6 | 1 | 25 | `compact` |
| `deep` | 8 | 12 | 1 | 50 | `standard` |

If `providers` is omitted, a named profile selects eligible providers up to that fan-out. If `profile` is omitted, the caller must supply `providers`. Omitting the profile keeps the previous default execution bounds; it does not select `standard`.

`deep` sets Exa and Firecrawl `scopeStrategy` to `per-scope` unless the caller overrides it. `deep` does **not** enable Exa `discovery` or `enrichment`, and it does **not** select an Exa `searchType`. Both follow-up features stay off until `enabled: true`.

Gateway principals may restrict `allowedProfiles`. A profile missing from that list is rejected.

Hosted MCP and Gateway searches clamp to host bounds, then to Gateway capability limits:

- Hosted defaults include `maxProviders: 8`, `maxRequestBudget: 5`, `maxTotalRequestBudget: 25`, `maxRetries: 2`, `maxTimeoutMs: 10000`, `maxDeadlineMs: 30000`, `maxProviderPageSize: 50`.
- `serpapi` has a higher provider timeout ceiling (`20000` ms in the checked-in Gateway template, contract ceiling `25000` ms).
- Effective timeouts are the minimum of the requested timeout, host bound, Gateway default, and any provider-specific ceiling.
- Local CLI Direct mode uses Core `EXECUTION_LIMITS` and does not apply hosted MCP byte clamping.

Profile presets are also clamped to those host bounds. Explicit overrides cannot exceed the selected profile.

## Budgets, retries, concurrency, and cancellation

Defaults when no profile is set: `concurrency: 3`, `requestBudget: 3` per provider, `retries: 1`, `timeoutMs: 8000`, `deadlineMs: 30000`, `maxResults: 25`. `totalRequestBudget` is optional.

Retries honor `Retry-After` and stop when the remaining deadline cannot fit another attempt. One provider timeout yields partial results from the others. Caller cancellation and host deadline expiry are distinct stop reasons. Aborting a request cannot guarantee that an upstream vendor stops billing a call it already received.

Per-scope web discovery can exceed the default request budget. Raise `execution.providerBudgets` and `execution.totalRequestBudget` only when you intend to spend those extra requests.

## Deduplication, ranking, and field states

Poros merges duplicates by canonical URL and keeps independent source evidence. Ranking is deterministic. Default mode `augment` adds caller preferences to query relevance, title relevance, evidence quality, source reliability, recency, and eligibility certainty.

Each field can be `confirmed`, `inferred`, `unknown`, or `conflicting`. `matchStatus` is `confirmed` or `uncertain`. Inferred Exa enrichment never upgrades a field to confirmed.

## Response projections

When `response.projection` is omitted, MCP returns the `full` envelope. Agents with tight context should set `compact` or `standard` and a `maxResponseBytes` budget. Poros drops complete trailing opportunities to fit the budget. It does not truncate JSON mid-object.

## Partial results and failures

`metadata.status` is `complete`, `partial`, or `failed`. Inspect `metadata.providers`, `stopReason`, and sanitized `errors`. A complete search with zero matches is still success. One unauthorized or timed-out provider does not erase the others.

## Cost and quota

Each upstream search, page, follow-up, and expansion can consume vendor credits and Gateway quota units. Discovery, validation, and capability tools do not. Quota units are not dollar invoices. Check the provider account before raising budgets. JobsPipe `includeTotalResults` reports a vendor count; it does not fetch extra pages.

## Examples

These MCP arguments are valid against the current search schema. Replace provider IDs with values from `poros_list_providers`. Real-provider searches can spend credits.

### Low-budget search

```json
{
  "profile": "quick",
  "query": "Frontend Engineer",
  "providers": ["jobspipe"],
  "execution": { "maxResults": 10, "retries": 0, "totalRequestBudget": 1 },
  "response": { "projection": "compact", "maxResponseBytes": 8192 }
}
```

### Global remote software engineering search

```json
{
  "query": "Software Engineer",
  "providers": ["exa", "jobspipe", "jobo"],
  "filters": { "remote": true, "unknownPolicy": "include" },
  "preferences": { "skills": ["TypeScript"], "preferRecent": true },
  "execution": { "maxResults": 15, "requestBudget": 2, "totalRequestBudget": 6 },
  "response": { "projection": "compact", "maxResponseBytes": 16384 }
}
```

`unknownPolicy: "include"` keeps listings whose remote flag is missing and marks them `uncertain`.

### Remote hiring eligibility for mainland China

```json
{
  "query": "Backend Engineer",
  "providers": ["jobspipe", "exa"],
  "filters": {
    "remote": true,
    "geoRestrictions": ["CN"],
    "unknownPolicy": "include"
  },
  "response": { "projection": "compact", "maxResponseBytes": 16384 }
}
```

Do not substitute `filters.locations: ["China"]` for hiring eligibility. A posting located in China, or marked remote, can still exclude mainland China.

### Previous 48 hours

Compute the timestamps when you send the request. The values below are illustrations only.

```json
{
  "query": "Product Designer",
  "providers": ["jobspipe"],
  "filters": {
    "publishedFrom": "2026-12-22T09:00:00.000Z",
    "publishedUntil": "2026-12-24T09:00:00.000Z",
    "unknownPolicy": "strict"
  },
  "response": { "projection": "compact", "maxResponseBytes": 16384 }
}
```

### Explicit JobsPipe constraints

```json
{
  "query": "Staff Engineer",
  "providers": ["jobspipe"],
  "filters": { "employmentTypes": ["full-time", "contract"] },
  "providerOptions": {
    "jobspipe": {
      "countryCodes": ["SG"],
      "seniorities": ["senior"],
      "includeTotalResults": true
    }
  }
}
```

`countryCodes` filters posting country. It is independent of `geoRestrictions`.

### Optional Exa discovery or enrichment

Both features are opt-in, consume remaining request budget, and may incur extra Exa cost. Leave them disabled unless you accept that processing.

```json
{
  "query": "Frontend Engineer",
  "providers": ["exa"],
  "providerOptions": {
    "exa": {
      "discovery": { "enabled": true, "maxSeeds": 2, "subpages": 4, "maxRequests": 1 },
      "enrichment": { "enabled": true, "maxCandidates": 5, "maxRequests": 1, "timeoutMs": 5000 }
    }
  },
  "execution": { "providerBudgets": { "exa": 3 }, "totalRequestBudget": 3 }
}
```

Validate with `poros_validate_request` before `poros_search`. Details, privacy notes, and evaluation commands are in [search quality](search-quality.md).
