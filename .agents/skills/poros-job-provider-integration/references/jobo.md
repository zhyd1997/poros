# Jobo Enterprise API

Verified against public documentation on 2026-12-06.

## Integration methods

Use the standalone REST API at `https://connect.jobo.world/api/jobs/search`
(`POST`) or `GET /api/jobs` for a Poros adapter. Authentication uses the
`X-Api-Key` header. Live keys bill per delivered job (no per-job charge on the
Unlimited plan); sandbox keys (`jbe_test_...`) call the same host and return
fictional data at zero cost. A developer MCP server and official Python SDK
exist, while a provider-maintained TypeScript SDK or Agent Skill was not
confirmed. [API overview](https://jobo.world/docs/api-reference/overview),
[The job object](https://jobo.world/docs/api-reference/jobs/object),
[Search recipes](https://jobo.world/docs/guides/search-recipes), and
[Sandbox](https://jobo.world/docs/sandbox).

## Search and Poros mapping

- `POST /api/jobs/search` accepts `queries` (OR array), `work_models`
  (`remote`, `hybrid`, `onsite`), `employment_types` (`full-time`, `part-time`,
  `contract`, `freelance`, `internship`, `temporary`), `languages` (ISO 639-1),
  `posted_after`, `posted_before`, `page` (1-based), `page_size` (1–100, default
  25), and `sort` (`relevance`, `date_posted`, `discovered`).
- Responses return `{ jobs: [...], total }`. Page-based search reaches at most
  100,000 results (`page * page_size`). Stop when `jobs.length < page_size` or
  `page * page_size >= total`.
- Filter values must be lowercase canonical keys (`remote`, `full-time`), while
  response fields carry display values (`Remote`, `Full-time`). Unrecognized
  filter values silently return `200` with `total: 0`.
- `listing_url` maps to `source.url`, `apply_url` maps to `applicationUrl`,
  `date_posted` maps to `publishedAt`, `updated_at` maps to `updatedAt`, and
  `created_at` is Jobo's indexing timestamp (keep in `evidence` only).
- `is_h1b_sponsor === true` confirms US visa sponsorship; `false` only denies
  H-1B specifically and must not be converted into global `visaSponsorship: false`.

## Cost and rights

- Rate limits on JobSearch endpoints: 180 req/min, 3,000 req/hr, 10,000 req/day.
- HTTP `402` indicates an exhausted wallet balance and must not be retried
  automatically.
- Verify commercial display, storage, and redistribution terms for employer text
  and ESCO/O*NET occupation taxonomy attribution before hosted production use.
