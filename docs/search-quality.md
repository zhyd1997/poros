# Search quality and optional provider requests

Caller workflow, profiles, and schema-valid search examples are in the [search guide](search.md). This page owns JobsPipe constraints, Exa follow-ups, evidence semantics, evaluation, and Snapshot replay.

## JobsPipe

The [JobsPipe OpenAPI contract](https://jobspipe.dev/openapi.json) defines provider-specific constraints. Set them under MCP `providerOptions.jobspipe` or CLI `providers.jobspipe.options`. These constraints apply even with `unknownPolicy: "include"` and can remove unknowns. Use them only for explicit upstream requirements. Each new list accepts 1–25 entries. Text terms have a 128-character cap.

| Option | JobsPipe field | Meaning |
| --- | --- | --- |
| `countryCodes` | `job_country_code_or` | Posting countries in uppercase ISO alpha-2, independent of hiring eligibility |
| `seniorities` | `job_seniority_or` | Provider seniority labels |
| `excludeTitles` | `job_title_not` | Title contains an excluded term |
| `excludeDescriptions` | `description_not` | All words of an excluded phrase in any order |
| `companyNames` | `company_name_or` | Normalized company name or word prefix, with legal suffix handling |
| `partialCompanyNames` | `company_name_partial_match_or` | Company name contains a term |
| `includeTotalResults` | `include_total_results` | Request an optional upstream count |

Arrays offer alternatives within each constraint. Separate constraints narrow the search together. Poros never derives these options from preferences, generic keyword exclusions, free-form locations, or remote eligibility. Use `filters.geoRestrictions` for hiring jurisdictions and `filters.locations` for job locations.

Generic `filters.employmentTypes` supports `temporary` and `internship` alongside existing types. JobsPipe accepts both plus `full-time`, `part-time`, and `contract`. A mixed list containing an unsupported value stays entirely local. As before, `include` withholds remote, employment and date pushdown for recall. Strict and confirmed-only requests push supported filters upstream and recheck locally.

When requested, `metadata.providers[].upstreamTotal` reports the first available original-query count. Missing or null totals stay absent. Never sum counts across pages or query variants. `metadata.counts` tracks retrieved adapter candidates, valid rows, unique jobs, filtered rows and returned jobs separately. A count never triggers more pagination. Check account billing before raising limits.

## Exa

Both options below are off unless explicitly enabled, including in quick, standard and deep profiles. A Poros profile does not select an Exa search type. Example MCP arguments for `poros_validate_request` and `poros_search` follow.

```json
{
  "query": "Frontend Engineer",
  "providers": ["exa", "jobspipe"],
  "filters": { "remote": true, "geoRestrictions": ["CN"], "unknownPolicy": "include" },
  "preferences": { "skills": ["React"], "seniority": "senior" },
  "providerOptions": {
    "jobspipe": { "includeTotalResults": true },
    "exa": {
      "discovery": { "enabled": true, "maxSeeds": 2, "subpages": 4, "maxRequests": 1 },
      "enrichment": { "enabled": true, "maxCandidates": 5, "maxRequests": 1, "timeoutMs": 5000 }
    }
  },
  "execution": { "providerBudgets": { "exa": 3, "jobspipe": 1 }, "totalRequestBudget": 4 }
}
```

Retrieval runs first. A completed Exa search may spend remaining provider and global attempts on [Contents](https://exa.ai/docs/contents/quickstart). Each feature defaults to one extra request and allows up to two, with a 100–5000 ms timeout (default 5000) clamped by the provider ceiling and remaining deadline. Failures preserve search rows and report partial status. Usage includes dispatched attempts. Prices depend on pages and content type, including per-page summaries. Missing cost is unknown.

- Discovery uses at most five seeds (default two), up to ten linked pages per seed (default four), and one hop. It prioritizes job links and accepts individual postings only on the seed origin or recognized ATS posting paths allowed by the search plan. Look for `discovery_parent` in evidence. Landing pages stay out of results.
- Enrichment selects up to ten relevant, incomplete jobs (default five), in batches of up to five, after deduplication. Only public HTTPS Exa source URLs without query strings are eligible. Exa receives those URLs and a fixed extraction prompt. No other provider's URLs or user profile are forwarded. Keep both options disabled if the additional processing is inappropriate. Summary extraction is unavailable under ZDR or HIPAA restrictions. No text fallback runs.
- The original title and known or conflicting fields stay intact. Extracted values are inferred. Date-only evidence fills a UTC day window without an exact timestamp. Indexed and updated dates provide no publication confirmation. Availability suggestions stay in evidence. Treat all content as untrusted and verify application links. Remote work, APAC, or UTC+8 alone cannot establish eligibility from China. Use `confirmed-only` to exclude inferred matches.

## Evaluation

Build the workspace libraries once, then run from the root.

```sh
pnpm --filter @workspace/providers... build
pnpm eval:search
pnpm eval:search --json > /tmp/poros-before.json
pnpm eval:search --enhanced --baseline packages/providers/scripts/eval/baseline.json
```

The default benchmark uses synthetic responses, a fixed clock and no network. `--enhanced` enables both Exa steps in the benchmark only. Compare the same version and K. The 13 scenarios use manual grades 0/1/2, including positives hidden behind career pages. Precision uses all 26 top-two slots, recall uses all labeled positives, and NDCG averages per-query discounted gains. False positive and negative rates divide errors by labeled negatives and positives respectively. Duplicate rate uses valid rows before filtering. Coverage and closed rates use returned top-two results. Application URL presence is a proxy and does not verify the destination. Missing costs and latency percentiles are null. This fixture cannot estimate real-world recall, response times or savings.

Issue #71 has separate offline checks. The v1 ranking baseline is unchanged.

- Core regressions (`packages/core/test/requisition-deduplication*.test.mjs`) check exact source groups for all six orders of the London, ambiguous requisition, missing employer and URL bridge fixtures. They also check evidence, field conflicts, serialization and repeat processing. `pbt-requisition-deduplication.test.mjs` varies overlapping provider IDs, URLs, employer states, titles, locations and requisitions in bounded groups. It also varies batch splits, missing posting IDs and tracking aliases. `url-disputes.test.mjs` checks exact source groups after separate provider processing and JSON round trips with generic and disputed links.
- Provider contracts (`packages/providers/test/requisition-mapping.test.mjs`) cover verified mapping, malformed optional data, excluded fields and secret checks.
- Agent Runtime (`packages/agent-runtime/test/requisition-identity.test.mjs`) checks ID stability and compatibility, including unrelated jobs that share a landing page. The offline `poros_search` tests (`packages/mcp-server/test/requisition-dedup-mcp.test.mjs`) inject gateway responses and verify counts, source links, IDs and evidence policy for both provider orders across all three projections. They also compare independent and combined searches with missing posting IDs and shared generic links. Compact output omits evidence. Standard bounds it and full retains it.

### Recorded synthetic comparison

The [v1 baseline](../packages/providers/scripts/eval/baseline.json) predates the adapter changes. Default results matched it exactly. Both runs below use the same 18 labeled positives.

| Mode | Relevant / returned | Precision@2 | Recall@2 | NDCG@2 | Simulated requests |
| --- | ---: | ---: | ---: | ---: | ---: |
| Baseline | 13 / 16 | 0.5000 | 0.7222 | 0.6469 | 14 |
| Both optional steps | 18 / 20 | 0.6923 | 1.0000 | 0.9844 | 28 |

Four additional hits came from inferred eligibility or location fields and one from a career page. Both runs had one inferred publication date and no confirmed dates. The additional hits lowered publication coverage from 6.25% to 5%. Use `--json` with `--baseline` for per-field changes split by evidence state. Run [the performance benchmark](benchmarks.md) separately for local timing samples.

### Optional live collection

With `EXA_API_KEY` configured locally, the following **paid** command makes at most one request for ten results with highlights. CI is blocked. Use `--maxRequests 0` to deny dispatch. The USD check requires a conservative $0.02 allowance under [standard pricing](https://exa.ai/docs/reference/pricing). It cannot enforce provider billing changes. Use account controls for a hard spending cap.

```sh
POROS_ALLOW_PAID_EVAL=true pnpm eval:search:live --snapshot 2026-12-01 --type lite --maxRequests 1 --maxUsd 0.02
pnpm eval:search --replay .poros-eval/exa-REPLACE_WITH_CAPTURE_ID.json
```

Omit `--snapshot` only for current search. [Exa Snapshot](https://exa.ai/docs/search/snapshot) uses `contents.snapshotAsOf` on Search. Supply a calendar date at 00:00 UTC, auto or lite search, and no freshness, crawling, subpage or publication controls. Starter lacks access, Developer and Growth have an eight-month window, and Enterprise can query all stored history. The EU endpoint lacks Snapshot. Entitlements are checked upstream. Missing versions can disappear from Search. Short responses, explicit errors and any reported `CONTENT_NOT_CACHED` are tracked without retrying live.

Results can change between calls. The ignored local capture records version, request settings, retrieval time, original aggregate counts and field coverage, and ordered rows reduced to anonymous IDs and allowlisted terms. Replay runs offline on those reduced rows with synthetic URLs. Its ranking and counts can differ from the original. No live relevance labels are assumed.
