# Headcount Labs

Verified against public documentation on 2026-12-06.

## Integration methods

Use the Jobs REST API for an adapter. REST takes an API key in the
`Authorization: Bearer` header. The provider also documents an OAuth MCP
server and a keyless MCP endpoint for limited read-only use. Its terms prohibit
automated bulk copying through the keyless endpoint. Node.js examples are
available. A provider-maintained TypeScript SDK or Agent Skill was not
confirmed from the developer documentation. [Developer overview](https://headcountlabs.com/developers/)
and [MCP guide](https://headcountlabs.com/mcp/).

Discover operations through the [documentation index](https://headcountlabs.com/llms.txt).
The [OpenAPI reference](https://headcountlabs.com/docs/openapi-reference/)
identifies the [machine-readable specification](https://api.headcountlabs.com/openapi).
The rendered reference was readable during review. Direct retrieval of the
JSON was denied, so confirm the operation there before generating types.

## Search and Poros mapping

- `GET /v1/jobs` supports text (`q`), employer, title and location filters.
  `POST /v1/jobs/search` accepts structured JSON. Test translations such as
  Poros `full-time` to the provider's `full_time` against the operation's
  accepted values. [API reference](https://headcountlabs.com/docs/openapi-reference/).
- The list envelope contains `data` and `next_cursor`. Send that opaque value
  as `cursor` with the same filters, sort and limit. A null cursor ends the
  walk. Normal job pages accept 1–250 rows. Treat a rejected cursor as a failed
  continuation so restarting cannot silently rebill earlier pages.
  [Pagination](https://headcountlabs.com/docs/pagination/).
- A combined `job_id` can represent multiple postings. Read the documented
  state/value objects for fields such as title and employer. Use an identified
  posting's URL and publication date when present. Scope a source posting ID
  to its upstream source to avoid collisions. Preserve unknown states and
  check required posting-level attribution before displaying a row.
  [Field dictionary](https://headcountlabs.com/docs/fields/) and
  [source rights](https://headcountlabs.com/data-rights/).

## Cost and rights

The published rate card allows 100,000 records per organization per UTC
calendar month, then USD 0.01 per 1,000 delivered. Repeat deliveries count.
Counts and empty results consume no records. The documented request limit is
60 per minute, with 1,000 requests per UTC day on the free allowance. Confirm
the account's actual terms, including legacy pricing, and distinguish a
temporary throttle from a spend cap before allowing retries.
[Pricing](https://headcountlabs.com/pricing/) and
[limits](https://headcountlabs.com/docs/rate-limits/).

Headcount licenses its database under ODbL 1.0 and its own field values under
DbCL 1.0. Commercial copying and reuse of covered data are permitted. Public
use requires attribution, and publishing a derivative database can trigger
share-alike obligations. Employer descriptions, marks, and personal data need
separate rights. Account for withdrawals in stored copies.
[Data licence](https://headcountlabs.com/license/) and
[terms, sections 9–12](https://headcountlabs.com/terms/).

## Resolve before production

Can Poros preserve required credits through deduplication and display? Which
fields may it store or redistribute, and how would a public merged database
meet the licence? Confirm the account rate card and the current raw schema.
