# TheirStack Jobs API

Verified against public documentation on 2026-12-06.

## Integration methods

Use the standalone REST endpoint `POST https://api.theirstack.com/v1/jobs/search`
with `Authorization: Bearer <THEIRSTACK_API_KEY>`. OpenAPI/Swagger documentation
is published at `https://api.theirstack.com/openapi`. A provider-maintained
TypeScript SDK or Agent Skill was not confirmed.
[Search Jobs reference](https://theirstack.com/en/docs/api-reference/jobs/search_jobs_v1)
and [API Reference](https://theirstack.com/en/docs/api-reference).

## Search and Poros mapping

- **Mandatory filter rule**: Every search request MUST specify at least one of
  `posted_at_max_age_days`, `posted_at_gte`, `posted_at_lte`, `job_id_or`, or a
  company identifier filter (< 50 values). `discovered_at_*` does not satisfy this
  rule. Poros applies a configurable `defaultMaxAgeDays` (default 30) when no
  publication date filter or `companyDomains` filter is supplied.
- `job_title_or` matches all words in each entry in any order. Commas inside
  title or description patterns return HTTP `422` — strip commas before sending.
- Use `workplace_types_or` (`remote`, `hybrid`, `on_site`) instead of the
  deprecated `remote` boolean filter.
- `employment_statuses_or` accepts `full_time`, `part_time`, `contract`,
  `temporary`, `internship`.
- `limit` is 1–25 on the free plan and up to 500 on paid plans. Pagination uses
  0-based `page` (or `offset` / `cursor`).
- Map `date_posted` (`YYYY-MM-DD`) to `publishedAt` with date-only evidence;
  keep `discovered_at` in `evidence` only.

## Cost and rights

- Consumes 1 API credit per returned job record (200 free credits on new
  accounts). Do not treat credit counts as USD monetary costs.
- HTTP `402` indicates insufficient credits and must not be retried.
- Confirm commercial redistribution and storage rights under the account's
  TheirStack agreement before enabling hosted redistribution.
