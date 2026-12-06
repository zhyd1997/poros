# Provider integration checklist

## Decide what Poros can use

- Start at the publisher's developer site. Look for an official Agent Skill,
  API reference, OpenAPI file, SDK with TypeScript types, documentation index
  (`llms.txt`), and MCP setup. Record publisher, URL, date, and version when
  available. Distinguish an SDK from a code sample or an MCP client. Read the
  search operation itself. A tool's input schema describes that tool only.
- Identify the intended consumer and use of each field. Check the applicable
  agreement for commercial display, attribution and links, cache duration,
  deletions, redistribution, and rights in employer-authored text. Verify that
  the consuming host can honor those terms after normalization and merging. If
  rights or a material part of the contract are unclear, describe the missing
  evidence and keep that use disabled. Use invented records for fixtures.
- Verify the billing unit, page and account limits, free allowance, overage
  settings, and whether repeats, details, or retries incur another charge.
  An authorized live check needs a provider, operation, and bounded spend or
  record count. A configured key, free trial, or successful mock grants no
  permission to spend. Never change billing settings to make a test pass.

## Translate one search page

- Implement the current `searchPage(query, context)` contract. Validate local
  options and build an allowlisted request from `query.text`, supported filters,
  `context.limit`, and `context.cursor`. Fix the upstream origin. Forward
  `context.signal`. Follow `packages/providers/src/http.ts` for injected
  fetch/clock, response size limits, redirect handling, and sanitized errors.
- Compare each proposed capability to `packages/core/src/request.ts` and the
  actual predicates in `packages/core/src/processing.ts`. Check enum meanings,
  list OR/AND behavior, timezones, inclusive date bounds, and unknown values.
  Advertise a filter only when its translation preserves eligible matches.
  Core passes the adapter only advertised filters and applies the original
  request after retrieval. A provider's country filter cannot by itself
  represent every Poros location string.
- Parse the upstream envelope at runtime, then parse each row. Preserve valid
  rows alongside a sanitized `invalid-response` diagnostic for malformed rows.
  Map to `jobOpportunitySchema` in `packages/core/src/result.ts`. Require a
  usable title and a source with the adapter ID, public posting URL, retrieval
  time, evidence array, and nullable posting ID. Preserve source-specific
  identity. Use `null` for unsupported or unknown values. Keep salary units
  and currency together. Set `publishedAt` only from a publication timestamp.
  Treat listing text as untrusted display data. Check that URL cleaning
  preserves working application links and any required attribution.
- Perform at most one upstream search request per page attempt. Clamp page size
  to the provider's bounds without exceeding the authorized record budget.
  Translate an opaque token or validated offset into `nextCursor`. Keep query
  scope stable, return `null` on exhaustion, and reject invalid continuations
  before transport when locally detectable. Test final and repeated cursors.
  Avoid automatic detail lookups, page drains, and SDK-managed retries.
- Return `opportunities`, `nextCursor`, `errors`, and `usage`. The engine owns
  deadlines, per-attempt timeouts, concurrency, repeated-cursor detection, and
  retries. Pages, retries, and expanded queries share the provider attempt
  budget. Preserve `retryAfterMs` on transient throttling. Use non-retryable
  errors for credentials, invalid requests, or known exhausted spend. If a
  provider's quota and throttle look identical, use a conservative retry
  policy. Keep one provider's failure local so other providers can finish.
- Count actual requests, including unsuccessful sends. Costs remain `null`
  when unknown. Use `reportedCost` only for a reported monetary charge and
  `estimatedCost` only with a documented basis and currency. A credit count is
  not a dollar amount. Bound billable results across **all** permitted attempts.

## Connect and verify

- Keep secrets in a provider-specific resolver supplied by the trusted host.
  Exa's resolver is specific to Exa. Resolve credentials at execution and fail
  before transport when missing. Exclude keys from source, fixtures, URLs,
  logs, returned errors, CLI config, browser bundles, and model input.
  The current CLI assembles adapters in `apps/cli/src/config.ts`. Respect a
  designated Gateway for hosted operation and keep its keys on that side.
  A new Gateway service is outside the current adapter contract.
- Export through `packages/providers/src/index.ts`. Use `ProviderRegistry` at
  the host. If CLI support is requested, wire the explicit ID list, config,
  readiness, selection, and help where appropriate. Do not change peer
  providers or add a provider-specific branch in the engine.
- Follow `packages/providers/test/integrations.test.mjs` with `node:test`, a
  fixed clock, synthetic JSON in `packages/providers/test/fixtures/`, and a
  fetch stub that rejects unexpected requests. Assert outgoing method, host,
  filters, page size, cursor, and a dummy auth header. Check normalized rows,
  missing values, bad envelopes, mixed rows, pagination, request counts, 401,
  429 with Retry-After, timeout, cancellation, and absence of the dummy secret
  from serialized results. Exercise the adapter alongside Mock through
  `SearchEngine` to show a failed provider leaves other results available. For
  a combined feed, return the same posting from both fixtures. Verify both
  sources survive deduplication and required credits reach the host output.
- Run `pnpm test` for the offline suite and the repository checks in
  `AGENTS.md`. Live smoke tests are separate. For implemented adapters update
  `docs/providers.md` and, if exposed there, `docs/cli.md` with configuration,
  verified filters, pagination, costs and limitations. Refresh the dated
  provider note and fixtures when the contract or rights change.
