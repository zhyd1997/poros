# Search architecture

`@workspace/core` owns the search plan, provider scheduler, normalization, filtering, ranking, and usage accounting. The host registers search adapters from `@workspace/providers` and selects their IDs for each search. The engine works without a model, database, or web runtime.

## Package boundaries

```text
apps/cli → @workspace/core
         → @workspace/providers → @workspace/core
         → @workspace/llm       → @workspace/core
```

The three libraries expose compiled ESM and TypeScript declarations. Node applications can import core and register their own adapters. The separate Next.js web graph uses the shared UI and database scaffolding.

## Search lifecycle

1. Validate the request and policy. Capture one UTC reference instant for ranking, resolve explicitly selected provider IDs in stable order, and forward only filters each adapter advertises.
2. Dispatch individual pages through a bounded FIFO queue. Defaults allow three concurrent attempts, three attempts per provider, one retry, eight seconds per attempt, and thirty seconds overall. Retries honor provider backoff within the remaining budget. A failed provider can return useful earlier pages.
3. Validate candidate records. Merge compatible postings using provider-scoped IDs or recognized posting URLs. Preserve source records and keep ambiguous requisitions separate. Conflicting eligibility observations become unknown.
4. Recheck hard filters locally. Average the requested ranking criteria with equal weights. Skill matches receive fractional credit, and recency declines linearly across thirty days. Stable posting identity breaks score ties. Apply the final result limit after ranking the retrieved candidates.
5. Return opportunities, contributions, diagnostics, and usage. Provider attempts count dispatches; request totals use adapter-reported usage. Token counts and costs can be unknown. Inspect provider stop reasons to distinguish exhaustion, a budget limit, a deadline, and failure.

The trusted host owns credentials and execution policy. Retrieved content is untrusted display data. A future Gateway can instantiate these same adapters server-side and expose only validated search input and the result envelope. [Gateway roadmap](roadmap.md)

## Optional query expansion

The host can inject implementations of the core `QueryExpander` interface. Choose an expander and model for a search through the `llm` option. Omit that option for deterministic search. The following example assumes a registry containing the mock search provider.

```ts
import { SearchEngine } from "@workspace/core";
import { createMockQueryExpander } from "@workspace/llm";

const expander = createMockQueryExpander({ demo: ["Frontend Engineer"] });
const engine = new SearchEngine(registry, undefined, [expander]);
const result = await engine.search(
  { query: "UI Engineer" },
  { providers: ["mock"], llm: { provider: "mock", model: "demo" } },
);
```

Planning validates the selection. Execution calls the chosen expander once with the query text, model ID, and abort signal. Each provider processes the original query first, followed by up to two distinct variants. All queries retain the original filters and share the provider's attempt budget, including pagination and retries.

Expansion gets the shorter of the attempt timeout and half the remaining search deadline. On failure or invalid output, the engine uses the original query and returns a sanitized diagnostic. Caller cancellation applies to the whole search. Inspect `metadata.expansion` for the expansion outcome and usage. Overall completion status reflects search-provider outcomes. Token counts and costs remain unknown unless the adapter reports them.

The mock returns configurable fixtures keyed by model ID. Run `pnpm exec turbo test --filter=@workspace/llm...` to exercise the mock and core engine offline.
