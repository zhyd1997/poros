# Changelog

Poros records release notes in this file and keeps detailed engineering reports in `docs/quality/v0.5.3-quality-report.md`, `docs/release-0.5.0.md`, and `docs/release-0.4.0.md`. Versions below refer to the root `package.json` version. Publishing a git tag or a GitHub Release is a separate operator step.

Root and all 12 Poros production packages (`@workspace/core`, `@workspace/providers`, `@workspace/llm`, `@workspace/logger`, `@workspace/gateway-contracts`, `@workspace/gateway-client`, `@workspace/agent-runtime`, `@workspace/mcp-server`, `poros-cli`, `poros-mcp`, `@workspace/gateway`, `@workspace/mcp-worker`) are `0.5.7`. Gateway contract remains `1.2.0`. Result schema remains `schemaVersion: 1`. `apps/web`, `packages/db`, `packages/ui`, and `packages/typescript-config` remain `0.7.1`.

## 0.5.7

Patch release for work merged after `0.5.6`. Gateway contract remains `1.2.0`. Result schema remains `schemaVersion: 1`.

### Added

- **Shared structured logger**: `@workspace/logger` is a zero-dependency ESM logger with level filtering, immutable child context, allowlisted fields, and injectable sinks. Gateway and MCP Worker logs now go through this package.
- **Remote search diagnostics**: Remote `poros_search` emits one allowlisted terminal `search.completed` or `search.failed` event, plus bounded provider details. HTTP 200 can still report `searchStatus=partial` or `searchStatus=failed`. MCP `requestId` correlates with Gateway `correlationId` and, when present, `executionId`.
- **Optional `POROS_LOG_LEVEL`**: Gateway and MCP Worker accept `debug`, `info`, `warn`, `error`, or `silent`. Production defaults to `info`. Local defaults to `debug`. Unknown values fall back to `info`.

### Changed

- **Worker console logs**: Default Gateway and MCP Worker console output is one structured object per event. Injected HTTP test sinks keep the historical Gateway `(level, payloadString)` and MCP safe-object contracts. Application logs omit queries, credentials, tokens, request bodies, and raw URLs.

### Compatibility & Deployment

- MCP tool contracts, Gateway contract `1.2.0`, and `schemaVersion: 1` remain compatible. No new secrets or bindings are required. Operators who want a non-default log level can set optional `POROS_LOG_LEVEL`. Production deployment remains a separate manual operator step. Redeploy Gateway and MCP Worker together so both report `0.5.7` and share the same structured log format.

## 0.5.6

Patch release for work merged after `0.5.5`. Gateway contract remains `1.2.0`. Result schema remains `schemaVersion: 1`.

### Added

- **Cross-provider requisition deduplication**: Core merges compatible postings from different providers when both sources confirm the same employer and report the same explicit requisition ID. Matching proceeds in stages: provider-local posting IDs, canonical posting URLs, then employer-scoped `sources[].employerRequisitionId`. Different known employers, requisitions, or same-provider posting IDs veto a merge. Ambiguous bridges stay separate.
- **Greenhouse requisition mapping**: The Greenhouse adapter maps verified optional `requisition_id` to `sources[].employerRequisitionId`. Malformed optional values are ignored without dropping the job. Greenhouse `internal_job_id` and unverified aggregator IDs remain provider-specific.

### Changed

- **Stable opportunity IDs**: MCP projections honor a supplied nonblank `job.id`. Generated `opp_` IDs prefer an undisputed employer-scoped requisition, then an undisputed canonical application URL, then a canonical source URL. Generic careers pages cannot establish a posting match. Previously generated IDs can change when scoped requisitions or better posting links become available.

### Compatibility & Deployment

- MCP tool contracts, Gateway contract `1.2.0`, and `schemaVersion: 1` remain compatible. Keep source links and posting IDs alongside `job.id` when comparing older exports. No new secrets, bindings, or upstream requests are required. Production deployment remains a separate manual operator step.

## 0.5.5

Patch release for work merged after `0.5.4`. Gateway contract remains `1.2.0`. Result schema remains `schemaVersion: 1`.

### Added

- **JobsPipe constraints**: Explicit country, seniority, title and description exclusions, company filters, and optional upstream totals. Generic employment types now include `temporary` and `internship`. Preferences stay soft; generic hard filters are rechecked locally.
- **Optional Exa follow-ups**: One-hop career-page discovery and structured extraction for relevant, incomplete Exa candidates. Both features default to off in every execution profile. Extracted fields are labeled inferred; availability suggestions stay in evidence.
- **Offline search evaluation**: `pnpm eval:search` runs 13 labeled synthetic scenarios. Opt-in Exa Snapshot collection and sanitized replay support later comparison. See [search quality](docs/search-quality.md).

### Changed

- **CI validation**: Split GitHub Actions into independent workflows and replaced custom affected detection with native path filters. Quality & Security still runs on every pull request and `main` push.
- **Documentation**: Reorganized project guides around tasks, added search and deployment entry points, and refreshed current-state operator docs.
- **Agent skills**: Updated repository skills and lockfiles, and improved slug safety for non-ASCII names.
- **Unit tests**: Split large MCP server branch-coverage suites into smaller files.

### Compatibility & Deployment

- MCP tool contracts, Gateway contract `1.2.0`, and `schemaVersion: 1` remain compatible. Existing searches keep the same default behavior because Exa discovery and enrichment stay off unless requested.
- Enabling Exa follow-ups can spend extra provider requests and content credits. Upgrade the Gateway before turning those features on. Production deployment remains a separate manual operator step.

## 0.5.4

Patch release for work merged after `0.5.3`. Gateway contract remains `1.2.0`. Result schema remains `schemaVersion: 1`.

### Fixed

- **Provider timeout ceilings**: `@workspace/agent-runtime` now clamps implicit and explicit provider timeouts to a lower effective ceiling during execution-policy planning, including Gateway searches. Mixed-provider searches keep independent timeouts.

### Changed

- **Shared MCP server**: Extracted transport-independent MCP server construction, tool registration, and formatters into `@workspace/mcp-server`. Renamed `apps/mcp` to `apps/mcp-local` while keeping the `poros-mcp` package and executable names. The MCP Worker no longer depends on `poros-mcp`.
- **Homepage and web branding**: Added the responsive Poros homepage, Muse repository URL setup, and distinct Grok Bot / Grok Build marks. Starter-kit web packages remain `0.7.1`.
- **CI validation**: Optimized GitHub Actions workspace setup, added web coverage, and skipped workflows for skills markdown-only changes.

### Compatibility & Deployment

- `pnpm poros-mcp`, the `poros-mcp` executable, MCP tool contracts, Gateway contract `1.2.0`, and `schemaVersion: 1` remain compatible. Clients that launched `apps/mcp/bin/poros-mcp` should use `apps/mcp-local/bin/poros-mcp`.
- No new secrets, bindings, contract change, or schema change is required. Production deployment remains a separate manual operator step.

## 0.5.3

Maintainability, Correctness & Reliability Release. Full measured before-and-after evidence is in [`docs/quality/v0.5.3-quality-report.md`](docs/quality/v0.5.3-quality-report.md).

### Fixed

- **Effective provider eligibility resolution**: Added internal eligibility resolution in `@workspace/agent-runtime` (`src/eligibility.ts`) that merges profile defaults, host defaults, and caller options before validation and filters automatic candidates before applying profile capacity. Direct quick profile now recognizes valid caller-supplied Greenhouse boards, and Gateway quick profile skips unconfigured Greenhouse in favor of eligible `mock` while retaining explicit provider diagnostics.
- **Request-scoped Gateway capability memoization**: Added an internal `OperationContext` (`src/operation-context.ts`) owned by each validation, search, or provider-list invocation that lazily memoizes one in-flight capability discovery promise, shares it across planning/catalog/authorization/bounds, propagates request deadlines and cancellation, and disposes resources in `finally` with zero duplicate capability HTTP calls.
- **Hardened security scanner validation**: Fixed `scripts/security-scan.mjs` to validate `pnpm audit` JSON schemas, fail closed on audit errors or non-zero exits with zero counts, classify the full deduplicated advisory path set before truncating displayed paths, and suppress trailing non-JSON text under `--json` (`apps/cli/test/security-scan.test.mjs`).

### Changed

- **Shared typed search planning & `AgentRuntime` decomposition**: Reduced `packages/agent-runtime/src/runtime.ts` from 2,467 lines to 326 lines by extracting typed search planning (`search-plan.ts`), execution (`search-executor.ts`), capability/catalog building, profile/policy/Gateway planning, input validation, limits validation, assembly, and projection while ensuring zero paid execution during validation.
- **Subsystem structural refactoring**:
  - Gateway `src/routes/execute.ts` (1,075 → 39 lines) decomposed into `src/execute/` modules with one reservation owner and one upstream dispatch owner per attempt.
  - MCP Worker `src/oauth.ts` (10-line facade) decomposed into `src/oauth/`, `src/auth/`, `src/mcp-http/`, and `src/middleware/` while preserving OAuth 2.1 integration and keyed Durable Object locking.
  - Providers `src/web-discovery.ts` (30-line facade) decomposed into `src/web-discovery/`, verification modules, and per-adapter request/pagination/parser/mapper modules.
  - Core `src/geography.ts` (20-line facade) and `src/temporal.ts` (26-line facade) decomposed into `src/geography/` and `src/temporal/`, alongside decomposition in CLI (`apps/cli/src/cli.ts`: 168 lines), Gateway Client, and LLM.
- **Dead-code & duplication reduction**: Removed 40 confirmed unused internal exports (retaining 4 documented false positives imported by tests/scripts), reducing duplicate blocks (≥12 lines) from `29` to `4`, Oxlint quality warnings from `196` to `42`, max cyclomatic complexity from `125` to `29`, max cognitive complexity from `178` to `24`, largest algorithmic function from `833` to `116` lines, and largest algorithmic file from `2,467` to `398` lines.
- **Automated quality & coverage gates**: Tightened `scripts/analyze-quality.mjs` with `REPO_CEILINGS`, repo-wide `15/15/80/400/4/5` checks on non-declarative production `src/` files, and tight 23-function `LEGACY_FUNCTION_RATCHETS`. Added 7 offline branch-coverage test suites, lifting total coverage from `89.45% / 79.11% / 90.68% / 88.31%` to `93.01%` lines / `82.99%` branches / `93.21%` functions / `90.53%` statements (Workers), and raised `scripts/coverage-thresholds.json` workspace and high-risk module gates.

### Security

- Upgraded compatible direct dependencies (`@supabase/supabase-js`, `@supabase/ssr`, `next`, `tailwindcss`, `@tailwindcss/postcss`, `prisma`, `@prisma/client`, `@prisma/adapter-pg`, `@modelcontextprotocol/client`, `@modelcontextprotocol/server`, `lint-staged`) and added 4 narrowly scoped same-major `pnpm.overrides` (`baseline-browser-mapping`, `cross-spawn`, `effect`, `fast-uri`).
- Both `pnpm audit --prod` (baseline: 3 high, 2 moderate) and `pnpm audit --dev` (baseline: 1 critical, 19 high, 13 moderate, 2 low) now report **0 vulnerabilities across all severities**. Secret scan: `0` findings (`984` files). Static security scan: `0` errors (`204` production `src/` files).

### Compatibility & Deployment

- 100% backward compatible across Bearer authentication, OAuth 2.1, PR #41 refresh replay detection / delegation hashing / clock-skew TTL / keyed DO locking / DCR quota ordering, PR #42 host-aware metadata / `offline_access` / persistent connections / telemetry / consent / 405 handling, existing MCP clients, execution profiles, Cloudflare configurations, Gateway contract `1.2.0`, `schemaVersion: 1`, and all 7 public package export sets.
- No new public exports, MCP tools, Gateway endpoints, secrets, bindings, or storage migrations are required. Production deployment remains a separate manual operator step.

## 0.5.2

OAuth Interoperability & Authentication Metadata Fixes

- Initial OAuth discovery requests `poros:read poros:search offline_access` for a persistent connection. Resource permissions remain read and search. Refresh requires explicit consent. Access-token-only grants remain valid until expiry and may need a one-time reconnect for renewal.
- `poros_get_capabilities` reports host OAuth support separately from the caller scheme, including both hybrid paths. The human-readable summary includes the authentication boundary.
- Token issuance and refresh events report refresh token presence, lifetime in seconds for the access token and effective offline scope without logging credentials.
- Authenticated OAuth GET and DELETE on `/mcp` return 405 after token checks without Gateway calls. Bearer verification and POST authorization remain unchanged.
- Offline regression tests cover discovery through expiry, refresh rotation and continued access. Live reconnect and renewal checks on this version remain pending.

Deploy only the MCP Worker using the existing OAuth configuration. No storage migration, new secrets, contract change or schema change is required. [Verification and rollback](docs/oauth.md#verify-an-existing-oauth-deployment)

## 0.5.1

OAuth & Gateway Delegation Hardening Patch Release. Gateway contract remains `1.2.0`. Result schema remains `schemaVersion: 1`.

### Security

- **Full-history refresh token replay detection after client authentication**: Every rotated refresh token hash is retained until grant expiry (`previous` → `used`). Replaying any previously rotated refresh token after rotation first runs full client authentication (preventing unauthenticated family revocation or status oracles against confidential clients) and then revokes the entire token family across both the `OAuthState` SQLite ledger and `OAUTH_KV` before returning `400 invalid_grant` (OAuth 2.1 / RFC 9700).
- **Validated DCR quota with configurable per-IP cap**: Dynamic Client Registration admission (`OAuthState.admitRegistration`) now runs inside `clientRegistrationCallback` after JSON and metadata validation (including rejecting ASCII control characters in `redirect_uris`) and enforces an atomic per-IP cap (default 20/UTC day via `MCP_OAUTH_DCR_PER_CALLER_DAILY_LIMIT`, scoped to verified `cf-connecting-ip` callers) alongside the global cap (default 100/UTC day via `MCP_OAUTH_DCR_DAILY_LIMIT`).
- **Constant-time hybrid legacy digest check**: `MCP_LEGACY_TOKEN_DIGESTS` comparison in `hybrid` mode now uses a constant-time scan instead of `Array.includes`.

### Fixed

- **Delegation clock-skew headroom**: MCP Worker now mints `Poros-Delegation` claims with a 25-second default TTL (`DELEGATION_ISSUANCE_TTL_MS`, floored to integer) under the Gateway’s strict 30-second verification ceiling (`DELEGATION_MAX_TTL_MS`), preventing `401` re-authentication loops when clocks differ by up to 5 seconds.
- **Exact raw wire body delegation hashing**: `delegationBodyHash` accepts `string | Uint8Array`, Gateway `readBoundedRequestJson` preserves exact `rawBytes` (including any UTF-8 BOM while still rejecting invalid UTF-8 with `400`), and MCP Worker `delegatedFetch` hashes raw wire bytes across string, `Uint8Array`, `ArrayBuffer`, and `Request` bodies while propagating correlation IDs and remaining request deadlines to Gateway `/health`.
- **Non-blocking Durable Object token exchange & concurrent refresh tolerance**: Replaced `ctx.blockConcurrencyWhile()` around external KV I/O in `OAuthState.exchange()` with a keyed in-memory async lock per authorization code or token family, preventing token exchanges or revocation traffic from stalling global read-only `/mcp` allowlist checks (`active()`) or unrelated families. Simultaneous in-flight refreshes of the same active refresh token return `400 invalid_grant` (`mcp.oauth.refresh_concurrent_conflict`) to the losing caller without revoking the winner’s freshly minted tokens, while any post-rotation replay still revokes the entire family.
- **RFC 6749 HTTP Basic client auth alignment**: Aligned `OAuthState.exchange()` Basic header parsing with `application/x-www-form-urlencoded` (`+` → space), required `:` separator, `400 invalid_request` on duplicate Basic + body auth, and `WWW-Authenticate: Basic` on `401 invalid_client`.
- **OAuth HTTP validation, UX, and full observability**:
  - Normalized `Content-Type` checks on `/authorize` and `/oauth/token` to case-insensitive media-type matching and stripped stale `content-length` headers when reconstructing bounded POST requests.
  - Added `Allow: GET` on `405` responses for `/.well-known/oauth-protected-resource*`.
  - Measured `GET /authorize` callback length previews with `URLSearchParams` (accounting for `! ' ( ) *` 3-byte expansion) before `beginConsent()` so accepted sessions cannot exceed `redirectMatchesRegistration`’s 4,096-character ceiling.
  - Rendered `"rate_limited"` HTML with `Retry-After` on `429` for `/authorize`, preserved `X-Request-Id` and `X-Content-Type-Options: nosniff` across all OAuth responses, forwarded `Set-Cookie` cleanup headers on failed consent POSTs, and treated unset `MCP_AUTH_MODE` as `bearer` in Origin middleware.
  - Added secret-free structured telemetry across `/oauth/token` (`mcp.oauth.token.issued`, `mcp.oauth.token.refreshed`, `mcp.oauth.token.revoked`, `mcp.oauth.refresh_replay_revoked`, `mcp.oauth.refresh_concurrent_conflict`, `mcp.oauth.error`, `mcp.oauth.unavailable`) with bounded `oauthGrantType`/`oauthCategory`/`oauthReason`, and separated `/mcp` OAuth storage `503` (`mcp.oauth.storage_unavailable`) and Gateway delegation `401` (`mcp.oauth.delegation_rejected`) from OAuth access-token `401` (`mcp.oauth.unauthorized`).

### Compatibility & Deployment

- 100% backward compatible across CLI, local stdio MCP, remote Streamable HTTP MCP, Gateway contract `1.2.0`, and `schemaVersion: 1`.
- Deploy both Gateway (for raw-body delegation hashing) and MCP Worker (for OAuth & delegation hardening) manually after running offline verification. No new secrets, KV namespaces, Durable Objects, or migrations are required.

## 0.5.0

Engineering Quality & Maintainability Release. Gateway contract remains `1.2.0`. No new search providers, user-facing features, or ranking semantic changes. Full Before vs After evidence is in [`docs/release-0.5.0.md`](docs/release-0.5.0.md).

### Added

- **Code coverage infrastructure & CI gates (`pnpm test:coverage`)**: Unified coverage runner (`scripts/coverage.mjs`) combining Node 22 native `--experimental-test-coverage` (8 workspaces, including CLI subprocesses) and `@vitest/coverage-istanbul` (Cloudflare Workers Vitest for `apps/gateway` and `apps/mcp-worker`), with baseline-calibrated workspace gates and stricter high-risk module gates (`scripts/coverage-thresholds.json`).
- **Static complexity & structural analysis (`pnpm analyze:quality`)**: `oxc-parser` AST analyzer (`scripts/analyze-quality.mjs`) and `.oxlintrc.quality.json` measuring cyclomatic complexity, cognitive complexity, nesting depth, function/file lengths, duplicate blocks, unused internal exports, and import-graph circular dependencies, enforcing `0` runtime cycles and strict budgets (file ≤ 400 lines, function ≤ 80 lines, cyclomatic ≤ 15, cognitive ≤ 15) on refactored core modules.
- **Property-based testing (`fast-check`)**: 11 seed-reproducible property-based tests in `packages/core/test/pbt-*.test.mjs` (`pnpm --filter @workspace/core test:pbt`) covering scheduler budgets/concurrency/cancellation/deadlines/cursors, deduplication idempotence & URL canonicalization, ranking finiteness/determinism/immutability/tie-breaking, and temporal window/timezone/leap-year boundaries.
- **Characterization tests**: 10 pre-refactor characterization tests (`packages/core/test/characterization-*.test.mjs`) locking down all 52 `@workspace/core` runtime exports and scheduler/processing behaviors.
- **Automated security quality gates (`pnpm security:scan`)**: `scripts/security-scan.mjs` (scoped `pnpm audit`, secret pattern/entropy scanner, Oxlint security checks), `.github/dependabot.yml`, `.github/workflows/codeql.yml`, PR `actions/dependency-review-action@v4`, and 7 new Gateway & MCP Worker security regression suites (`apps/gateway/test/security-regression.test.ts`, `apps/mcp-worker/test/security-regression.test.ts`).
- **Zero-cost concurrent load testing (`pnpm test:load`)**: Standalone harness (`scripts/load-test.mjs`) and manual `.github/workflows/load-test.yml` covering 14 scenarios from Core Smoke (1) through Stress (100), failure/timeout/cancellation/budget isolation, Gateway same-principal & multi-principal quota isolation, and MCP Worker Hybrid concurrent search + OAuth validation with zero paid upstream API calls.
- **Quality engineering documentation**: `docs/quality/{overview,coverage,complexity,property-based-testing,security-scanning,load-testing}.md` and `docs/release-0.5.0.md`.

### Changed

- **Refactored Core Search Engine (`packages/core/src/engine.ts`)**: Decomposed the 1,755-line monolith into a 14-line backward-compatible barrel backed by focused modules under `engine/`, `scheduler/`, `verification/`, and `expansion/` (including a shared `scheduler/page-attempt.ts` execution kernel for plain and planned providers).
- **Refactored Search Result Processing (`packages/core/src/processing.ts`)**: Decomposed the 1,625-line monolith into a 12-line backward-compatible barrel backed by 12 focused modules under `processing/` (`canonical-url`, `identity`, `compatibility`, `evidence`, `field-reconcilers`, `reconciliation`, `deduplication`, `filtering`, `ranking-criteria`, `ranking`, `pipeline`, `shared`).
- **Extended CI (`.github/workflows/ci.yml`)**: Added `quality-and-security` job and per-group coverage gates across `search-engine`, `gateway`, and `mcp` jobs while preserving frozen-lockfile installs, Lockfile Integrity, OAuth browser regressions, E2E suites, and Worker dry-runs.
- **Version bump**: Updated root and all 10 Poros production packages and Worker runtime identity strings to `0.5.0`.

### Fixed

- Prevented non-idempotent second-pass duplicate merging when `fieldStates.locations === "conflicting"` (`packages/core/src/processing/compatibility.ts`, discovered via `fast-check`).
- Normalized `-0` to `0` in `parseTimeZoneOffsetMinutes("-00:00")` (`packages/core/src/temporal.ts`, discovered via `fast-check`).
- Guarded `resolveJobPublicationWindow` against impossible calendar dates such as `2025-02-29T12:00:00Z` so they safely resolve to `unknown` (`packages/core/src/temporal.ts`, discovered via `fast-check`).

### Security

- Preserved all existing Bearer, OAuth 2.1, Hybrid, PKCE S256, DCR, Origin, delegation, rate-limit, and Durable Object quota boundaries and fail-closed defaults.
- Added automated dependency, static, and secret scanning plus security regression tests. Automated scanning is not an independent third-party security audit.

### Compatibility & Deployment

- 100% backward compatible across CLI, local stdio MCP, remote Streamable HTTP MCP, Gateway contract `1.2.0`, `schemaVersion: 1`, and all 52 `@workspace/core` exports.
- No new Cloudflare bindings, KV namespaces, Durable Objects, or Secrets Store keys required. Production deployment remains an explicit manual operator step.

## 0.4.2

Gateway contract remains `1.2.0`. MCP Worker-only OAuth scope discovery compatibility patch for clients that do not reliably perform step-up authorization.

### Changed

- Protected-resource metadata now advertises `scopes_supported: ["poros:read", "poros:search"]`.
- The initial `/mcp` WWW-Authenticate challenge requests `scope="poros:read poros:search"`.
- Authorization-server metadata continues to list `poros:read`, `poros:search`, and `offline_access`. `offline_access` remains a refresh grant only.
- Insufficient-scope failures log `mcp.oauth.insufficient_scope` with bounded `requiredScope` / `missingScope` diagnostics.

### Security

- Consent still displays only requested scopes. Tokens are not silently upgraded. Read-only tokens remain valid for discovery and still receive `403 insufficient_scope` on `poros_search`.
- No client-specific User-Agent bypasses. Bearer, OAuth, and Hybrid modes are unchanged. Gateway principal, delegation, PKCE S256, DCR, Origin, rate-limit, and quota controls are unchanged.

### Deployment

- Deploy only the MCP Worker. No secret, binding, or Gateway change is required.
- Disconnect and reconnect Gemini (or similar discovery-driven clients) after deploy so they re-read metadata and the challenge.
- Existing ChatGPT grants that already include `poros:search` do not need reauthorization.
- Do not deploy automatically from this tree.

```sh
pnpm --filter @workspace/mcp-worker typecheck
pnpm --filter @workspace/mcp-worker lint
pnpm --filter @workspace/mcp-worker test
pnpm --filter @workspace/mcp-worker test:oauth-browser
pnpm --filter @workspace/mcp-worker test:e2e
pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production
pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
```

## 0.4.1

Gateway contract remains `1.2.0`. Based on `0.4.0` (`549d10e`) with OAuth authorization UI polish and stricter callback validation.

### Added

- Branded, accessible consent, completion, and browser-facing authorization error pages under `apps/mcp-worker/src/ui/`, using Hono HTML, native CSS, semantic markup, light/dark system preference, and mobile layouts.
- Human-readable permission labels for requested scopes only (`Discover Poros tools`, `Search job opportunities`, `Maintain connection`), with technical scope identifiers as secondary metadata and a quota notice when search is requested.
- HTML error pages for invalid access tokens, authorization denial, interruption, configuration incompatibility, rate limits, temporary unavailability, verification timeouts, and consumed or expired authorization sessions when the browser prefers `text/html`. Machine-facing OAuth endpoints keep JSON errors.

### Changed

- Consent credential label is **Poros Access Token**, with helper text for administrator-issued tokens. The form field name remains `credential`.
- Consent and completion pages load a hashed stylesheet through CSP `style-src 'sha256-…'` without `unsafe-inline` or external assets.
- Callback validation (`redirectMatchesRegistration`) now compares registered non-OAuth query parameters with exact multiset semantics, rejects unexpected non-OAuth parameters, and rejects ambiguous OAuth response parameter combinations.
- Browser-facing consent errors classify by authenticator code and HTTP status instead of treating every Gateway verification failure as an invalid token.
- Accept negotiation for HTML vs JSON uses Hono `accepts()` (quality weights, `q=0`, wildcards, specificity) and keeps JSON as the conservative default.
- OAuth UI secondary text colors meet WCAG AA contrast on card surfaces; credential inputs use 16px font size on narrow viewports.
- Callback hostnames render in full without truncation; self-reported client names strip Unicode bidirectional controls.
- OAuth browser regression screenshots render production UI templates and write optional copies only when `POROS_OAUTH_ARTIFACT_DIR` is set.

### Security

- Same-origin consent completion architecture from `0.4.0` is preserved: consent `Referrer-Policy: same-origin`, completion `no-referrer`, nonce-authorized `location.replace`, `Cache-Control: no-store`, and `form-action` restrictions.
- External documentation links use `rel="noreferrer noopener"` and `referrerpolicy="no-referrer"`.
- No Gateway protocol contract change. Bearer, OAuth, and Hybrid modes are unchanged.
- Unavailable or timed-out Gateway verification no longer advises replacing a valid Poros Access Token.

### Deployment

- Deploy only the MCP Worker for the UI and callback-validation changes. No secret, binding, or Gateway change is required.
- Do not deploy automatically from this tree. Operators must run production deploy explicitly after offline checks.

```sh
pnpm --filter @workspace/mcp-worker typecheck
pnpm --filter @workspace/mcp-worker lint
pnpm --filter @workspace/mcp-worker test
pnpm --filter @workspace/mcp-worker test:oauth-browser
pnpm --filter @workspace/mcp-worker test:e2e
pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
```

Restart in-flight consent attempts after deploy. Enter the Poros Access Token on the new consent page.

## 0.4.0

Gateway contract `1.2.0`. Based on `v0.3.4` (`e4fe517`) plus OAuth MCP authentication, execution profiles, and the consent Origin fix (`30c64f2`).

### Added

- Optional OAuth 2.1 on `apps/mcp-worker` using `@cloudflare/workers-oauth-provider@1.4.2`: protected-resource metadata, authorization-server metadata, Dynamic Client Registration at `/oauth/register`, S256 PKCE, authorization codes, refresh tokens, and RFC 7009 revocation.
- Browser consent that proves an existing Gateway principal and then discards the credential. Scopes are `poros:read`, `poros:search`, and `offline_access`.
- Signed per-request Gateway delegation (`Poros-Delegation`, ECDSA P-256 / SHA-256) and Gateway contract `1.2.0`.
- `MCP_AUTH_MODE` values `bearer` (default), `oauth`, and `hybrid`.
- Named execution profiles `quick`, `standard`, and `deep`. Omitting `profile` preserves the previous defaults. `allowedProfiles` is returned only when the client sends `Poros-Capability-Features: profiles`.
- Operator docs for [OAuth](docs/oauth.md), [configuration](docs/configuration.md), [troubleshooting](docs/troubleshooting.md), and [security](docs/security.md).
- `pnpm --filter @workspace/mcp-worker smoke:oauth` for unauthenticated discovery, plus optional authenticated tool discovery.
- Offline quality corpus via `pnpm bench:offline`.

### Changed

- Remote MCP can authenticate with an OAuth access token. Bearer tokens remain the default and stay valid when `MCP_AUTH_MODE` is unset or `bearer`.
- Gateway authorization still reloads principal policy, quotas, rate limits, and Secrets Store credentials on every execution.
- Consent HTML uses `Referrer-Policy: same-origin` so browser form posts send a real `Origin`. Approve and Deny return a same-origin completion page. That page navigates to the client with `Referrer-Policy: no-referrer`.

### Fixed

- Consent approval no longer fails with `403 ORIGIN_NOT_ALLOWED` on Chrome when the page previously used `Referrer-Policy: no-referrer` (`Origin: null`). Null and cross-origin posts are still rejected.
- Chrome no longer drops a callback that redirects to a second origin after consent. Approve and Deny answer with a same-origin completion page instead of a `303` that `form-action` would follow.

### Security

- OAuth access tokens are not forwarded to the Gateway. Delegation claims bind issuer, audience, principal, key id, method, path, body hash, scope, and a lifetime of at most 30 seconds.
- Authorization codes are single-use and expire after five minutes. Refresh tokens are single-use. Registration does not create quota.
- No independent security audit is claimed for this release.

### Compatibility

- Existing Bearer installs keep working with no new bindings.
- Hybrid mode accepts a legacy Bearer token only when its SHA-256 digest is listed in `MCP_LEGACY_TOKEN_DIGESTS`, then validates it with the Gateway. A failed OAuth check does not fall through to another mechanism.
- Local stdio MCP and the CLI keep their existing credentials.
- OAuth tool calls require Gateway contract `1.2.0`. Bearer clients still accept an older additive Gateway contract.
- Dynamic Client Registration stays available for ChatGPT. The MCP authorization specification dated 2026-07-28 deprecates DCR for new implementations. Client ID Metadata Documents are not implemented.

### Deployment

- Deploy the Gateway with the public verification key before the MCP Worker. Keep production MCP in `bearer` until OAuth storage, the private key, and `MCP_AUTH_MODE` are set on purpose.
- Wrangler does not copy top-level `vars`, `OAUTH_KV`, or `OAUTH_STATE` into `env.production`. The inheritance warning is expected in Bearer mode.
- Do not publish this changelog entry as a live deploy. Production rollout remains operator-controlled. See [Manual rollout](docs/oauth.md#manual-rollout).

### Migration

Bearer-only self-hosters do not change configuration.

To add OAuth without removing Bearer clients:

1. Deploy the Gateway with `GATEWAY_DELEGATION_ISSUER`, `GATEWAY_DELEGATION_AUDIENCE`, and `GATEWAY_DELEGATION_KEYS`.
2. On the MCP Worker `env.production` block, add `OAUTH_KV`, `OAUTH_STATE`, migration `oauth-v1`, `MCP_OAUTH_ISSUER`, `MCP_DELEGATION_AUDIENCE`, and `MCP_DELEGATION_KID`. Upload `MCP_DELEGATION_PRIVATE_JWK` and `MCP_LEGACY_TOKEN_DIGESTS`.
3. Set `MCP_AUTH_MODE=hybrid` and deploy the MCP Worker.
4. Run `pnpm smoke:mcp-production` and `pnpm --filter @workspace/mcp-worker smoke:oauth`.

`MCP_OAUTH_ISSUER` must equal `GATEWAY_DELEGATION_ISSUER`. `MCP_DELEGATION_AUDIENCE` must equal `GATEWAY_DELEGATION_AUDIENCE`. `GATEWAY_PRINCIPALS_JSON` stays a Gateway secret.

### Operator-reported production check

On 2026-12-11 the operator reported that production OAuth was deployed, ChatGPT connected with Dynamic Client Registration, and ChatGPT executed a real job search. This changelog records that report. The documentation revision did not repeat the search and did not read production credentials.

ChatGPT Work is not a separate recorded check. Cursor, Cursor Cloud, Grok, Claude, Gemini, Codex, and the CLI were not part of that OAuth production run. Their evidence is in [the client guide](docs/agents/README.md).

## 0.3.4 and earlier

Milestone notes for `v0.1` through `v0.3.4` are in [docs/roadmap.md](docs/roadmap.md). They are not restated here.
