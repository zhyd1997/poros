# JobPostings API

Verified against public documentation on 2026-12-06. This provider operates
jobpostingsapi.com. JobsPipe is a separate service.

## Integration methods

The vendor links its [SKILL.md](https://jobpostingsapi.com/SKILL.md) from the
[official MCP guide](https://jobpostingsapi.com/mcp). Prefer that skill for
the vendor workflow when accessible. Direct retrieval returned HTTP 403 during
review, so its contents and format remain unverified.

For a Poros adapter use the documented REST interface. REST accepts
`x-api-key` or a bearer token. The hosted read-only MCP supports OAuth 2.1
with PKCE. The vendor publishes JavaScript/TypeScript examples. A maintained
typed REST SDK was not verified. The published OpenAPI JSON identifies itself
as 3.1.0, although the overview labels it 3.0. Read the operation in the
artifact you use. [Developer docs](https://jobpostingsapi.com/docs),
[OpenAPI JSON](https://jobpostingsapi.com/openapi.json), and
[machine-readable index](https://jobpostingsapi.com/llms.txt).

## Search and Poros mapping

- `GET /v1/jobs/search` accepts `q`, `country` (ISO-2), `city`, `remote`,
  `employment_type`, and `posted_after`, among other filters. Check date
  boundary semantics and location granularity before declaring a Poros filter.
  Set `include_attributed=false` for the direct-employer scope. Prefer
  `include_description=false` when full descriptions are unnecessary.
  [Search reference](https://jobpostingsapi.com/docs/searchjobs).
- Validate `data[]` and `meta`. The documented page size is 1–100.
  Continue with `cursor=meta.next_cursor` when `meta.has_more` is true and a
  token is present. Treat contradictory continuation metadata as malformed.
  Map `id` to the provider posting ID, `url` to the posting source,
  `posted_at` to publication time, and a vetted direct `apply_url` to the
  application URL. Discovery and update dates have different meanings.
  [Response fields](https://jobpostingsapi.com/docs/searchjobs).

## Cost and rights

Search costs one credit per returned job and zero for an empty result. Detail
reads also cost credits. The published sync tiers quote USD 0.25–0.49 per
1,000 jobs. Throughput and concurrency depend on the account and plan. A 429
requires honoring Retry-After with backoff and jitter. Core already backs off
but does not add jitter. If the host cannot honor the retry terms, disable
automatic retries for that execution. [Rate card](https://jobpostingsapi.com/pricing)
and [terms, section 12](https://jobpostingsapi.com/terms).

The terms grant application access and leave third-party copyrights with
their owners. Direct ATS origin and the `redistribution_allowed` flag help
select records. Neither establishes rights to employer-authored text.
Attributed records additionally carry source obligations. Check the intended
display, excerpts, stored copies, and downstream exports against the source
terms. Exclude any records whose obligations the host cannot fulfill.
[Terms](https://jobpostingsapi.com/terms) and
[record metadata](https://jobpostingsapi.com/docs/searchjobs).

## Resolve before production

Confirm the account's limits and effective credit price, permitted retention
and refresh intervals, and the right to redistribute individual fields. Verify
required attribution survives merged results before opting into attributed
sources. Recheck the publisher's skill and SDK status when implementing.
