# Poros roadmap

## Phase 1 delivery

The standalone engine and CLI support bounded multi-provider search, source-preserving deduplication, structured filtering, explainable ranking, and optional query expansion. The mock provider and mock expander run offline. Exa and Greenhouse have fixture-based HTTP contract tests. Live service verification requires an explicit provider-specific run. [Provider checks](providers.md)

## Current limits

- Exa discovery recognizes supported posting URLs on Greenhouse, Lever, and Ashby. Greenhouse coverage comes from the configured boards. Neither adapter establishes work authorization or remote eligibility from free text.
- Hard filters need explicit evidence. A date or remote filter can return zero matches when a source omits the relevant field. Timezone ranking compares declared zones. Working-hour overlap would require a richer schedule model.
- Concurrency, deadlines, and request budgets apply to a single search in one process. Each query and retry can consume a provider request. Adapters should promptly honor abort signals.
- The only bundled model adapter returns deterministic fixtures. Live provider availability, commercial entitlements, and hosted redistribution rights require separate verification.

## Next phase — trusted Gateway

1. Define an authenticated search endpoint that accepts validated search input. Keep provider selection, upstream origins, credential resolution, and maximum execution budgets under server control.
2. Construct the existing registry inside the Gateway. Inject the server’s resolver into upstream adapters. External agents submit queries and receive the versioned result envelope, including partial failures and usage.
3. Add shared quotas and rate limiting across callers before enabling concurrent hosted traffic. Verify applicable provider terms and account limits for the intended display and retention model.
4. Test the boundary with two independent callers, exhausted budgets, cancelled requests, and sentinel credentials. Verify that responses and diagnostics cannot expose upstream keys or another caller’s results.

A subsequent API or MCP client can target that Gateway. Decisions about persistence, billing, deployment, and a web search interface belong to later phases.
