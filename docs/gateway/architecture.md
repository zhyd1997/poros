# Poros Trusted Provider Gateway Architecture (`v0.2`)

The Poros Trusted Provider Gateway (`apps/gateway`) isolates upstream job-search API credentials inside a Cloudflare Workers execution boundary so humans and external AI agents can run Poros without possessing upstream provider API keys.

## Design Principles

- **Core remains runtime-agnostic**: `@workspace/core` owns request/result schemas, scheduling, filtering, deduplication, and explainable ranking. Search orchestration stays in Core rather than moving into the Gateway.
- **Zero provider duplication**: `apps/gateway` directly reuses `builtInProviders` from `@workspace/providers` and opt-in bounded `createOpenAICompatibleQueryExpander` from `@workspace/llm`.
- **Replaceable runtime boundary**: `@workspace/gateway-contracts` and `@workspace/gateway-client` depend only on Web Standard APIs and `@workspace/core` (zero Node.js or Cloudflare runtime APIs). Cloudflare-specific bindings live exclusively in `apps/gateway`.
- **Explicit execution modes (no silent fallback)**: `ProviderExecutor` supports `direct` and `gateway` execution modes. Gateway mode fails explicitly when misconfigured or unreachable rather than silently falling back to local keys.
- **Not an arbitrary HTTP proxy**: Clients select a registered `providerId` and supported `operation` (`search`, or opt-in `expand`). Upstream origins, HTTP methods, headers, and credential bindings are strictly server-controlled.

## Package Dependency Boundaries

```text
apps/cli ──▶ @workspace/core
         ──▶ @workspace/providers ──▶ @workspace/core
         ──▶ @workspace/llm       ──▶ @workspace/core
         ──▶ @workspace/gateway-contracts ──▶ @workspace/core
         ──▶ @workspace/gateway-client    ──▶ @workspace/core, @workspace/gateway-contracts

apps/gateway ──▶ @workspace/core
             ──▶ @workspace/providers
             ──▶ @workspace/llm
             ──▶ @workspace/gateway-contracts
```

`apps/gateway` has zero dependencies on `apps/cli`, `apps/web`, or `packages/db`.

## Request Execution Lifecycle

Every `POST /v1/providers/:providerId/execute` request traverses 13 deterministic steps:

1. **Trusted request ID**: Generate server-side `requestId = crypto.randomUUID()` and attach `X-Request-Id`, `Cache-Control: no-store`, and security headers.
2. **Abuse & body protection**: Reject credential-like URL query parameters (`token`, `api_key`, `authorization`, etc.), require `Content-Type: application/json`, and enforce a 64 KiB streaming body limit.
3. **Authentication**: Parse `Authorization: Bearer <POROS_GATEWAY_TOKEN>`, hash via Web Crypto `SHA-256`, and compare against every configured principal digest using `crypto.subtle.timingSafeEqual` (constant-time scan with no early exit). Reject unknown, disabled, expired, or revoked tokens; throttle invalid attempts with `RL_UNAUTHENTICATED`.
4. **Contract validation**: Validate `:providerId` and parse the JSON body against strict Zod schemas (`gatewayExecuteRequestSchema`), rejecting unknown keys and forbidden option names (`url`, `baseUrl`, `headers`, `apiKey`, `credentialBinding`, etc.).
5. **Authorization**: Verify `principal.allowedProviders` and `principal.allowedOperations` before resolving secrets, consuming quotas, or contacting upstreams.
6. **Edge rate limiting**: Apply location-local burst protection via Cloudflare Workers Rate Limiting bindings (`RL_PRINCIPAL_STANDARD` and, for expensive providers/operations, `RL_PRINCIPAL_EXPENSIVE`).
7. **Server provider validation**: Confirm the provider is registered, enabled in the current environment (`mock` is forcibly disabled in production), supports the requested operation, and passes strict adapter option validation and hosted ceilings (e.g., `greenhouse.boards <= 10`, `maxResultsPerQuery <= 50`, LLM `model` in `allowedModels`).
8. **Credential resolution**: Resolve secrets on demand solely for the authorized `providerId` via `GatewayCredentialResolver` (Cloudflare Secrets Store `.get()` in production; no cross-request caching so secret rotation takes effect immediately). Fail safely with `503 PROVIDER_UNAVAILABLE` if missing.
9. **Atomic quota reservation**: Reserve daily quota units in the SQLite-backed `QuotaCoordinator` Durable Object inside a synchronous `transactionSync()` before upstream dispatch. Fail closed (`503`) if the DO is unavailable.
10. **Bounded provider dispatch**: Execute `adapter.searchPage(...)` (or bounded `expand`) with a server-enforced timeout (`GATEWAY_MAX_TIMEOUT_MS`, max 10s) composed with request cancellation via `AbortSignal.any(...)`, `redirect: "manual"`, `credentials: "omit"`, and zero automatic retries inside the Gateway.
11. **Response validation & secret redaction**: Validate opportunities, scan all fields, internal `searchableContents`, and `nextCursor` against resolved upstream secrets and the caller's Gateway token, drop any tainted records, and enforce the 2 MiB response ceiling.
12. **Safe structured observability**: Emit one structured JSON log entry containing only non-sensitive metadata (`requestId`, `principalId`, `provider`, `operation`, `status`, `errorCode`, `durationMs`, `quotaUnits`, `upstreamRequests`, `opportunityCount`). Never log tokens, API keys, `Authorization` headers, search queries, or raw bodies.
13. **Normalized response**: Return either a schema-validated `200` envelope (carrying optional bounded `searchableContents` so Direct and Gateway modes achieve identical keyword filtering and ranking) or a typed `GatewayErrorEnvelope`.

## Workers Runtime Compatibility Audit

All 10 built-in providers (`exa`, `firecrawl`, `greenhouse`, `headcount-labs`, `jobo`, `jobpostings`, `jobspipe`, `mock`, `serpapi`, `theirstack`), `@workspace/core`, `@workspace/llm`, `@workspace/gateway-contracts`, and `@workspace/gateway-client` use pure Web Standard APIs (`fetch`, `URL`, `TextDecoder`, `AbortSignal`, `crypto.subtle`) with zero Node.js built-ins. `apps/gateway/wrangler.jsonc` intentionally omits `nodejs_compat`.

## Rate Limiting vs. Global Quota Semantics

- **Edge Rate Limiting (`ratelimits`)**: Location-local, eventually consistent burst protection per Cloudflare PoP. Never treated as globally exact usage accounting.
- **Authoritative Daily Quotas (`QuotaCoordinator` SQLite Durable Object)**:
  - Single coordinator (`getByName("global")`) per deployment environment for v0.2 so per-principal daily quota, per-provider shared daily quota, and optional per-principal-per-provider overrides are checked and incremented atomically in one `transactionSync()`.
  - Idempotent on `reservationId` (`requestId`), deterministic UTC midnight rollover (`YYYY-MM-DD`), bounded 7-day retention pruned via DO `alarm()`, and fail-closed on DO errors.
  - **No refund on uncertain attempts**: Once upstream dispatch begins, quota is not refunded on timeout, cancellation, or upstream failure because the upstream provider may already have billed the request.
  - **Cancellation caveat**: Aborting a client HTTP request propagates `AbortSignal` to the Worker's `fetch`, but cannot guarantee an upstream API stops processing or billing an already-received request.
  - **Estimated units vs. billing**: Quota units are deterministic server-configured request budgets, not exact upstream monetary invoices.
  - **Scalability & future sharding**: A single global DO comfortably handles low-to-moderate traffic (hundreds of req/s) with strong cross-scope atomicity. At higher volumes, shard by `(providerId, bucketDate)` for shared provider pools and `(principalId, bucketDate)` for principal pools using a two-phase reserve/commit protocol.

## Authentication & Future Identity Migration

v0.2 uses operator-managed high-entropy Bearer tokens (`pgw_<32-byte base64url>`) verified solely via server-stored `SHA-256` digests in `GATEWAY_PRINCIPALS_JSON`.

**Future migration path (v0.3+)**:
- Introduce short-lived signed JWTs (OIDC / workload identity / Cloudflare Access service tokens) behind the same `AuthenticatedPrincipal` middleware contract without modifying provider dispatch, authorization, or quota code.

## OAuth & Non-API-Key Providers

`GatewayCredentialResolver` models `kind: "none" | "api-key" | "multi-secret" | "unsupported-auth"` so future OAuth2-backed providers can plug into credential resolution without rewriting provider execution. v0.2 does not implement OAuth authorization or refresh-token lifecycles; unsupported providers fail safely with `PROVIDER_UNAVAILABLE`, and HiringCafe remains explicitly blocked/deferred due to lack of a standalone commercial REST API and restrictive personal-use terms.

## Observability vs. Durable Audit

Workers Logs and Traces (`observability.enabled = true`, `traces.enabled = true`) provide operational diagnostics and may be sampled (`head_sampling_rate`). They are distinct from durable financial or compliance audit records; sampled logs must not be treated as a complete billing ledger.
