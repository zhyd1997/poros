# Search providers

Build with `pnpm exec turbo build --filter=@workspace/providers...`. Register adapter instances with the core registry and pass the selected IDs to each search.

```ts
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  createExaProvider,
  createGreenhouseProvider,
  environmentCredentialResolver,
} from "@workspace/providers";

const registry = new ProviderRegistry();
registry.register(createGreenhouseProvider({ boards: ["your-board-token"] }));
registry.register(
  createExaProvider(
    {},
    {
      resolveCredential: environmentCredentialResolver(process.env),
    },
  ),
);
const result = await new SearchEngine(registry).search(
  { query: "frontend engineer" },
  { providers: ["greenhouse", "exa"] },
);
```

**Exa** searches recognized Greenhouse, Lever, and Ashby posting URLs in one request. Highlights supply excerpts. A page publication date leaves the job publication date unknown. When available, Poros records the upstream dollar estimate with its basis. A trusted host supplies the credential resolver, which runs only when the adapter executes. [Exa Search API](https://exa.ai/docs/reference/search)

**Greenhouse** reads one public employer board per request. Configure board tokens in search order and set the provider request budget to cover the desired boards and retries. Each page yields up to the requested limit. If a board has more matches, the next attempt reads that board again and resumes after the last emitted posting ID. Every read counts against the request budget. Search terms match against title, description, and location. Posting IDs include the board token. The update timestamp is retained as source evidence. [Greenhouse Job Board API](https://docs.greenhouse.io/job-board.html)

**Mock** supplies deterministic fixtures for offline searches. Register it explicitly with `createMockProvider()`.

## Transport and testing

Both HTTP adapters use fixed upstream origins, reject redirects, limit decoded responses to 4 MiB, and accept an injected fetch implementation and clock. Provider errors expose stable codes. Supply Exa credentials through the environment or a trusted resolver, outside search configuration.

Run `pnpm test` for offline contract and orchestration tests. To exercise a live adapter explicitly, build the packages, then run `pnpm --filter @workspace/providers test:live greenhouse` with `POROS_GREENHOUSE_BOARD` set, or `pnpm --filter @workspace/providers test:live exa` with `EXA_API_KEY` set. The Exa check makes one potentially billable search request. Each check reports only its status and result count.

## Add an adapter

1. Verify the standalone API endpoint, authentication, pagination, searchable fields, and access terms in the publisher’s reference. Record unsupported fields and access restrictions.
2. Implement the core `SearchProvider` interface in `packages/providers`. Give it a unique ID and advertise only filters the upstream can enforce. Validate configuration in the factory. Inject transport and any credential resolver.
3. Make at most one upstream request per `searchPage` call. Forward the abort signal, validate each row, preserve nullable facts and source evidence, and return the continuation, normalized diagnostics, and known usage. Core owns retries.
4. Export the factory and register it in the consuming host. For CLI support, wire its ID, enablement, and option validation in `apps/cli/src/config.ts`. Test valid pages, partial failures, malformed responses, cancellation, and redaction with synthetic data before any opt-in live check.
