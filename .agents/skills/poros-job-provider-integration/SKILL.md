---
name: poros-job-provider-integration
description: >-
  Assess, implement, or review a job search provider adapter for Poros.
  Use for API discovery, filter and job mapping, offline contract tests,
  or deciding whether provider terms permit a production integration.
---

# Integrate a Poros job provider

Start with the requested outcome. An assessment can end with a documented
blocker. Implement an adapter only when implementation is in scope.

1. Read the root `AGENTS.md`, `docs/providers.md`, and `docs/architecture.md`.
   Inspect `SearchProvider` in `packages/core/src/provider.ts` and the closest
   adapter in `packages/providers/src/`. Exa illustrates credential injection,
   Greenhouse illustrates continuation, and Mock supplies offline results.
2. Open only the matching provider note in `references/`. Start with
   [Headcount Labs](references/headcount-labs.md),
   [JobPostings](references/jobpostings.md),
   [Jobo](references/jobo.md),
   [TheirStack](references/theirstack.md), or
   [HiringCafe](references/hiringcafe.md). Follow publisher-maintained skills
   for the surfaces they cover. Recheck official sources for changes to
   schemas, entitlements, pricing, and terms before relying on a dated note.
3. Use the [provider checklist](references/provider-checklist.md) to translate
   the verified contract, test it offline, and record any production blockers.
   Keep vendor-specific behavior in its adapter. Export the factory and register
   it in the requesting host. Core already schedules providers, validates
   opportunities, filters, deduplicates, ranks, and aggregates usage.
4. Keep credentials in the trusted host or designated Gateway. Never embed,
   expose, or commit production keys. Never make a paid request without
   explicit authorization. Use mocked transport and synthetic fixtures by
   default. Verify commercial use, storage, and redistribution rights before
   enabling production. Never bypass access controls or platform restrictions.
   An MCP connector alone gives no entitlement to operate a commercial API.

For another provider, add a dated note in `references/<provider-slug>.md`.
Record official links, supported methods, verified capabilities, limitations,
Poros recommendations, and open questions. Keep shared instructions here.
