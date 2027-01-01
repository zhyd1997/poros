# Poros Trusted Provider Gateway Architecture

The Gateway authenticates public Bearer clients and, on the remote MCP OAuth path, signed `Poros-Delegation` credentials. Gateway contract `1.2.0` is required for delegation. Bearer clients remain supported. [Authorization flow and operations](../oauth.md). Deploy order and upgrades: [deployment](../deployment.md).


The Poros Trusted Provider Gateway (`apps/gateway`) isolates upstream job-search API credentials inside a Cloudflare Workers execution boundary so humans and external AI agents (via `apps/cli`, `apps/mcp-local`, or `apps/mcp-worker`) can run Poros without possessing upstream provider API keys.

## Design Principles

- **Core remains runtime-agnostic**: `@workspace/core` owns request/result schemas, scheduling, filtering, deduplication, and explainable ranking. Search orchestration stays in Core rather than moving into the Gateway.
- **Zero provider duplication**: `apps/gateway` directly reuses `builtInProviders` from `@workspace/providers` and opt-in bounded `createOpenAICompatibleQueryExpander` from `@workspace/llm`.
- **Replaceable runtime boundary**: `@workspace/gateway-contracts`, `@workspace/gateway-client`, and `@workspace/agent-runtime` depend only on Web Standard APIs and `@workspace/core` (zero Node.js or Cloudflare runtime APIs). Cloudflare-specific bindings live exclusively in `apps/gateway` and `apps/mcp-worker`.
- **Explicit execution modes (no silent fallback)**: `ProviderExecutor` supports `direct` and `gateway` execution modes. Gateway mode fails explicitly when misconfigured or unreachable rather than silently falling back to local keys.
- **Not an arbitrary HTTP proxy**: Clients select a registered `providerId` and supported `operation` (`search`, or opt-in `expand`). Upstream origins, HTTP methods, headers, and credential bindings are strictly server-controlled.

## Package Dependency Boundaries

```text
apps/cli         ──▶ @workspace/agent-runtime, @workspace/core, @workspace/providers, @workspace/llm, @workspace/gateway-client, @workspace/gateway-contracts
apps/mcp-local   ──▶ @workspace/mcp-server, @workspace/agent-runtime, @workspace/gateway-contracts, @modelcontextprotocol/server
apps/mcp-worker  ──▶ @workspace/mcp-server, @workspace/agent-runtime, @workspace/gateway-client, @workspace/gateway-contracts, @workspace/logger, @modelcontextprotocol/server
@workspace/mcp-server ──▶ @workspace/agent-runtime, @workspace/core, @workspace/gateway-contracts, @modelcontextprotocol/server
@workspace/agent-runtime ──▶ @workspace/core, @workspace/providers, @workspace/llm, @workspace/gateway-client, @workspace/gateway-contracts

apps/gateway    ──▶ @workspace/core
                ──▶ @workspace/providers
                ──▶ @workspace/llm
                ──▶ @workspace/gateway-contracts
                ──▶ @workspace/logger
```

`apps/gateway` remains strictly separate from `apps/mcp-worker` and has zero dependencies on `apps/cli`, `apps/mcp-local`, `apps/web`, or `packages/db`. Search orchestration stays in the invoking host: CLI, local MCP, or the MCP Worker. The Gateway executes one authorized Provider operation per request. In Cloudflare production deployments (`v0.3.2+`), `apps/mcp-worker` connects to `apps/gateway` via a Cloudflare HTTP Service Binding (`env.GATEWAY -> poros-gateway-production`) while keeping portable HTTPS transport supported and preserving full Bearer token authentication, principal authorization, rate limits, and DO quotas on every call.

## Request Execution Lifecycle

Every `POST /v1/providers/:providerId/execute` request traverses 13 deterministic steps:

1. **Trusted request ID & transport hygiene**: Generate server-side `requestId = crypto.randomUUID()`, attach `X-Request-Id`, `Cache-Control: no-store`, and security headers, reject credential-like URL query parameters, require strict `application/json` media type on `POST`, and validate `Content-Length` against the 64 KiB body limit.
2. **Coarse pre-authentication abuse protection**: Enforce `RL_PREAUTH` (`300 req / 60s` per trusted `cf-connecting-ip`, or shared `unknown-caller` bucket when metadata is absent — including internal Cloudflare Service Binding calls; ignores `X-Forwarded-For` / `X-Real-IP` / `Forwarded`) before authentication or body parsing on all non-`/health` routes.
3. **Authentication**: Bound `Authorization` header size (`<= 600` bytes) and syntax before loading principal policy or running SHA-256; reject missing/malformed/unknown/disabled/expired/revoked tokens while throttling via path-independent `RL_UNAUTHENTICATED` (`30 req / 60s` per trusted caller identity). Principal policy strictly enforces unique principal IDs and unique `tokenSha256` digests.
4. **Principal-tier edge rate limiting**: Enforce the authenticated principal's configured `rateLimitTier` (`standard` -> `RL_PRINCIPAL_STANDARD` `60/60s`; `restricted` -> `RL_PRINCIPAL_RESTRICTED` `15/60s`) keyed by `principal:<id>` consistently across `/v1/capabilities` and `/v1/providers/:providerId/execute`.
5. **Contract validation**: Validate `:providerId`, stream bounded JSON body (`<= 64 KiB`), and validate against `gatewayExecuteRequestSchema`, recursively rejecting forbidden/prototype keys, excessive nesting, and unknown fields.
6. **Authorization**: Verify `principal.allowedProviders` and `principal.allowedOperations` before expensive rate limits, secrets, quota, or upstream dispatch.
7. **Server provider validation & expensive burst limit**: Confirm the provider is registered, enabled (`mock` forcibly disabled in production), supports the requested operation, and apply `RL_PRINCIPAL_EXPENSIVE` (`20/60s`) for paid/expensive providers and LLM expansion.
8. **Strict provider input validation**: Validate provider-specific option schemas, hosted ceilings (`greenhouse.boards <= 10`, `jobo`/`jobspipe` `sources <= 20`, `theirstack.countryCodes <= 50`, `maxResultsPerQuery <= 50`), pagination cursors, execution unit scopes, and LLM `allowedModels` BEFORE resolving secrets or reserving quota.
9. **Credential resolution**: Resolve secrets on demand solely for the authorized `providerId` via `GatewayCredentialResolver` (Cloudflare Secrets Store `.get()` in production; zero cross-request caching so secret rotation takes effect immediately). Fail safely with `503 PROVIDER_UNAVAILABLE` if missing.
10. **Atomic quota reservation**: Reserve conservative daily quota units (accounting for cost-amplifying options such as Exa `searchType: "deep"` and Firecrawl `contentMode: "markdown"`) in the SQLite-backed `QuotaCoordinator` Durable Object inside `transactionSync()` before upstream dispatch. Fail closed (`503`) if the DO is unavailable or (`500`) on reservation parameter conflict.
11. **Bounded provider dispatch**: Execute `adapter.searchPage(...)` (or bounded `expand`) with a server-enforced timeout. `GATEWAY_MAX_TIMEOUT_MS` is the default Provider timeout ceiling (checked-in default `10000` ms). `GATEWAY_PROVIDER_TIMEOUTS_JSON` supplies Provider-specific overrides that may be lower or higher than that generic ceiling, within schema bounds up to `25000` ms. The checked-in template sets `serpapi` to `20000` ms. Caller-requested `timeoutMs` is read for the `search` operation. The effective timeout is `Math.max(100, Math.min(ceiling, requested ?? ceiling))`. Caller cancellation and the timeout signal are composed with `AbortSignal.any(...)`. On the OAuth path, remaining delegation lifetime is an additional cancellation boundary. Dispatch also uses abort-raced bounded response body streaming, `redirect: "manual"`, `credentials: "omit"`, and zero automatic retries inside the Gateway.
12. **Response validation & secret redaction**: Validate both `search` and `expand` outgoing envelopes against shared Zod schemas, scan all fields, bounded `searchableContents`, and `nextCursor` against resolved upstream secrets and the caller's Gateway token, and enforce the 2 MiB response ceiling.
13. **Safe structured observability & normalized response**: Emit one structured JSON log entry containing only non-sensitive metadata and return either a schema-validated `200` envelope or a semantically faithful `GatewayErrorEnvelope` preserving upstream error semantics and exact/conservative usage metadata.

## Workers Runtime Compatibility Audit

All 10 built-in providers (`exa`, `firecrawl`, `greenhouse`, `headcount-labs`, `jobo`, `jobpostings`, `jobspipe`, `mock`, `serpapi`, `theirstack`), `@workspace/core`, `@workspace/llm`, `@workspace/gateway-contracts`, and `@workspace/gateway-client` use pure Web Standard APIs (`fetch`, `URL`, `TextDecoder`, `AbortSignal`, `crypto.subtle`) with zero Node.js built-ins. `apps/gateway/wrangler.jsonc` intentionally omits `nodejs_compat`.

## Rate Limiting vs. Global Quota Semantics

- **Edge Rate Limiting (`ratelimits`)**: Location-local, eventually consistent burst protection per Cloudflare PoP. Never treated as globally exact usage accounting.
  - `RL_PREAUTH` (ns `1005`/`2005`, `300/60s`): Coarse pre-auth ingress shield on non-`/health` routes keyed by trusted `cf-connecting-ip` (`unknown-caller` fallback, which also aggregates internal Service Binding traffic from `apps/mcp-worker` while `apps/mcp-worker` enforces per-client-IP edge limits).
  - `RL_UNAUTHENTICATED` (ns `1001`/`2001`, `30/60s`): Tight path-independent throttling for missing/malformed credentials, failed auth attempts, and unauthenticated unknown-route probing.
  - `RL_PRINCIPAL_STANDARD` (ns `1002`/`2002`, `60/60s`): Standard-tier authenticated principal limit keyed by `principal:<id>`.
  - `RL_PRINCIPAL_RESTRICTED` (ns `1004`/`2004`, `15/60s`): Restricted-tier authenticated principal limit keyed by `principal:<id>`.
  - `RL_PRINCIPAL_EXPENSIVE` (ns `1003`/`2003`, `20/60s`): Additional burst limit for expensive providers and LLM expansion keyed by `principal:<id>:<providerId>`.
  - **Fail-closed binding policy**: Missing rate-limit bindings fail closed with `500 INTERNAL_ERROR` so misconfiguration never silently disables security protections; runtime limiter errors fail closed with `503 PROVIDER_UNAVAILABLE` (`retryable: true`).
- **Authoritative Daily Quotas (`QuotaCoordinator` SQLite Durable Object)**:
  - Single coordinator (`getByName("global")`) per deployment environment so per-principal daily quota, per-provider shared daily quota, and per-principal-per-provider overrides (tracked continuously across the day) are checked and incremented atomically in one `transactionSync()`.
  - Internal reservation idempotency verifies `(reservationId, bucketDate, principalId, providerId, operation, units)` match exactly and rejects mismatched duplicate reservation IDs with `conflict: true` without mutating counters. Internal reservation idempotency does **not** make HTTP `POST /execute` requests end-to-end idempotent.
  - Deterministic UTC midnight rollover (`YYYY-MM-DD`), bounded 7-day retention pruned via DO `alarm()` (rescheduling only while rows remain), and fail-closed on DO errors.
  - **No refund on uncertain attempts**: Once upstream dispatch begins, quota is not refunded on timeout, cancellation, or upstream failure because the upstream provider may already have billed the request.
  - **Cancellation caveat**: Aborting a client HTTP request propagates `AbortSignal` to the Worker's `fetch` and aborts body reads, but cannot guarantee an upstream API stops processing or billing an already-received request.
  - **Estimated units vs. billing**: Quota units are deterministic server-configured request budgets (with conservative multipliers for Exa `deep`/`deep-lite` and Firecrawl `markdown`), not exact upstream monetary invoices.
  - **Scalability & future sharding**: A single global DO comfortably handles low-to-moderate traffic (hundreds of req/s) with strong cross-scope atomicity. At higher volumes, shard by `(providerId, bucketDate)` for shared provider pools and `(principalId, bucketDate)` for principal pools using a two-phase reserve/commit protocol.

## Authentication

Operator-managed Bearer tokens (`pgw_` plus 32 random bytes) are verified by SHA-256 against `GATEWAY_PRINCIPALS_JSON` on the Gateway. That document is not copied to the MCP Worker.

Remote MCP OAuth uses a second Gateway credential. The MCP Worker signs a `Poros-Delegation` header. The Gateway checks issuer (`GATEWAY_DELEGATION_ISSUER`), audience (`GATEWAY_DELEGATION_AUDIENCE`), key id, a public P-256 JWK from `GATEWAY_DELEGATION_KEYS`, a 30-second expiry, the HTTP method, the path, and the body hash. The same `AuthenticatedPrincipal` policy then applies. OIDC, workload identity, and Cloudflare Access are not implemented.

Bearer clients and the public Gateway HTTPS API remain supported. OAuth does not replace them.

## Upstream provider credentials

`GatewayCredentialResolver` models `kind: "none" | "api-key" | "multi-secret" | "unsupported-auth"`. This is how upstream vendor keys are loaded. It is not the MCP OAuth server. No built-in provider uses an upstream OAuth refresh token. `unsupported-auth` fails with `PROVIDER_UNAVAILABLE`. HiringCafe remains unimplemented because it has no standalone commercial REST API that this project can redistribute. `greenhouse` uses public board tokens and has no secret binding.

## Observability vs. Durable Audit

Gateway and MCP Worker application logs go through `@workspace/logger` in each Worker's observability module (`apps/gateway/src/observability/logger.ts`, `apps/mcp-worker/src/observability/`). Workers Logs and Traces (`observability.enabled = true`, `traces.enabled = true`) provide operational diagnostics. Checked-in Wrangler config keeps log `head_sampling_rate` at `1` and trace `head_sampling_rate` at `0.1`. These logs are distinct from durable financial or compliance audit records and must not be treated as a complete billing ledger.
