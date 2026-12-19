# Security

This page describes controls that the current code implements, and the operational habits that keep them intact. It is not an independent audit report. Poros has no published third-party security audit, compliance certification, or bug-bounty attestation in this repository.

The M8ven badge on the README is a third-party trust score for the MCP server. It is not a certification from the MCP maintainers or from an AI platform.

## Credential isolation

Upstream provider API keys are resolved in two places only:

- Direct mode, inside the local CLI or stdio process environment.
- The Gateway, through Cloudflare Secrets Store bindings listed in [configuration](configuration.md).

Remote MCP and Gateway clients do not receive those keys. Tool arguments reject `token`, `apiKey`, `gatewayUrl`, and `headers`. URL query parameters that look like credentials are rejected with HTTP 400.

The MCP Worker does not bind Secrets Store and does not load `GATEWAY_PRINCIPALS_JSON`. OAuth access tokens are checked on the MCP Worker and are not forwarded. The Gateway sees either the legacy principal token or a short-lived delegation.

A shared Gateway principal is shared quota and shared authorization. It is not a per-user account. Give people separate principals when attribution matters. Do not reuse a principal id for a new owner.

## OAuth

When `MCP_AUTH_MODE` is `oauth` or `hybrid`, the MCP Worker is both the protected resource (`<issuer>/mcp`) and the authorization server. `@cloudflare/workers-oauth-provider@1.4.2` provides registration, consent transactions, token encryption, and refresh. Poros adds PKCE `S256`, scope limits, a single-use code ledger, revocation fencing, and Gateway delegation.

Implemented properties:

- Dynamic client registration accepts up to eight HTTPS redirect URIs, with no control characters, no userinfo, and no fragment. Registration does not create a principal or a quota. Admission runs after metadata validation and enforces a configurable per-IP cap (default 20/UTC day for verified `cf-connecting-ip` callers via `MCP_OAUTH_DCR_PER_CALLER_DAILY_LIMIT`) and global cap (default 100/UTC day via `MCP_OAUTH_DCR_DAILY_LIMIT`). Client records live 90 days.
- Authorization requires PKCE `S256` and the `poros:read` scope. Unknown scopes are rejected. Protected-resource metadata (`scopes_supported`) advertises only resource execution permissions (`poros:read`, `poros:search`), while the initial `401` `WWW-Authenticate` challenge advertises `poros:read poros:search offline_access` so standards-following MCP clients can request persistent refresh grants up front. `403 insufficient_scope` challenges request only the resource permissions required for the operation and never force `offline_access`. Refresh tokens are issued only when the user explicitly consents to `offline_access`, and the consent page explains token refresh and revocation.
- Consent posts must come from the issuer origin. The consent page uses `Referrer-Policy: same-origin`. Redirects back to the client use `no-referrer`. `Origin: null` and cross-origin posts are rejected.
- Consent and completion HTML use `default-src 'none'`, hashed `style-src`, consent `form-action 'self'`, and a per-response nonce for the completion navigation script. External footer links set `noreferrer`.
- Callback URLs must match the registered HTTPS redirect URI. Non-OAuth query parameters are compared as an exact multiset. Unexpected parameters and ambiguous OAuth response combinations are rejected. Oversized authorization requests whose `URLSearchParams`-encoded callback would exceed 4,096 characters are rejected before starting consent.
- The browser credential (Poros Access Token) is sent only to the Gateway capabilities endpoint and then discarded. Poros stores an opaque subject and the verified principal id.
- Authorization codes last five minutes and are single-use. Refresh tokens are single-use even during the provider’s previous-token retry window; every rotated refresh token hash is retained until grant expiry (`previous` → `used`). Replaying any rotated refresh token after rotation first authenticates the client (never revoking on failed confidential-client auth) and then revokes the entire token family in both SQLite and `OAUTH_KV`. Simultaneous in-flight refresh races return `400 invalid_grant` to the loser without revoking the winner’s newly issued tokens. A lost post-rotation token response can require a new consent.
- Access tokens default to 15 minutes (maximum 1 hour). Refresh tokens default to 30 days. Revocation uses the token endpoint and the RFC 7009 form. Revocation is written to the Durable Object before the response returns.
- Public issuers accept a token only for the exact canonical origin and `/mcp` path. The issuer is configuration, not a forwarded host header.

Client ID Metadata Documents, OIDC claims, and a separate authorization Worker are not implemented.

## Token validation

Gateway Bearer tokens are high-entropy strings (`pgw_` plus 32 random bytes from `pnpm --filter @workspace/gateway token:generate`). The Gateway stores only SHA-256 digests in `GATEWAY_PRINCIPALS_JSON` and compares them in constant time across the whole principal list. Policy then enforces `enabled`, `expiresAt`, and `revokedAt`.

OAuth access tokens are opaque tokens from the authorization server. The MCP Worker checks the resource, the Durable Object allowlist, expiry, and scopes on every request. It does not cache a successful check across requests. Unsupported `GET` and `DELETE` requests to `/mcp` still enforce Origin validation, rate limits, and OAuth access-token verification (including Durable Object revocation, expiry, audience, and `poros:read` scope) before returning `405 METHOD_NOT_ALLOWED` with `Allow: POST`, while avoiding unnecessary Gateway `/health` and `/v1/capabilities` calls.

Delegations are `Poros-Delegation` credentials signed with ECDSA P-256 and SHA-256. The Gateway checks issuer, audience, key id, expiry, HTTP method, path, and the SHA-256 of the raw wire request body. The MCP Worker mints delegations with a 25-second default TTL (leaving 5 seconds of clock-skew headroom under the Gateway’s strict 30-second verification ceiling), and expiry can never outlive the access token or the MCP deadline. The same request can be replayed inside that window. TLS or a Service Binding protects the hop. There is no separate replay cache.

## Signing keys

Generate the P-256 key on an operator machine, outside the repository. The private JWK is `MCP_DELEGATION_PRIVATE_JWK` on the MCP Worker. The public JWK ring is `GATEWAY_DELEGATION_KEYS` on the Gateway. Verification rejects a ring entry that still contains `d`.

Rotate by publishing the new public key beside the old one, switching the MCP private key and `MCP_DELEGATION_KID` together, checking one signed request, and removing the old public key after the last 30-second delegation expires. If the private key leaks, remove its verifier immediately.

## Origin validation

Requests that omit `Origin` are allowed. That is the normal path for non-browser MCP clients. If `Origin` is present, it must match an entry in `MCP_ALLOWED_ORIGINS`, except a consent POST whose origin is exactly `MCP_OAUTH_ISSUER`.

Do not clear this check in production and do not allow `null`. The consent Origin failure mode is fixed by the referrer policy on the consent page, described in [troubleshooting](troubleshooting.md#origin_not_allowed).

## Principal policy and permissions

A principal allows providers and operations. `search` is required for execution. Optional `allowedProfiles` limits `quick`, `standard`, and `deep`. The field is returned on capabilities only when the caller sends `Poros-Capability-Features: profiles`. Omitting `profile` on a search keeps the previous default bounds.

OAuth scopes and principal policy both apply. `poros:read` covers initialize, discovery, and validation. `poros:search` is required before a delegated execute call. The Gateway reloads the principal and applies allowlists, rate limits, quota, and secret resolution on every execution. Disabling the principal stops new execution even if an agent still holds an access token.

Edge rate limits fail closed when the binding is missing (HTTP 500) or throws (HTTP 503). Daily quotas live in the Gateway `QuotaCoordinator` Durable Object. Quota is not refunded after an upstream dispatch has started.

## Production secrets

- Upload `GATEWAY_PRINCIPALS_JSON`, `GATEWAY_DELEGATION_KEYS`, and `MCP_DELEGATION_PRIVATE_JWK` with `wrangler secret put`. Do not put them in `vars` or in git.
- Hybrid `MCP_LEGACY_TOKEN_DIGESTS` is a secret. It contains digests, not raw tokens.
- Keep development and production KV namespaces, Durable Objects, signing keys, issuers, and audiences separate.
- Logs and traces are configured to avoid authorization headers, token bodies, and OAuth query strings. Do not add those fields to debug logs.
- Wrangler deploy replaces dashboard-only variables. Keep production-only values in an untracked config or reconcile them before deploy.

## Trust boundary

External clients terminate at the MCP Worker. The Gateway is the only component that holds upstream credentials and principal policy. A Service Binding is not an authentication bypass. Local stdio and the CLI stay outside that boundary and use their own environment credentials.

OAuth state is an availability dependency: one Durable Object per environment serializes code exchange and revocation. KV replication can lag. The Durable Object allowlist is what authorizes a token. Losing that object or the signing key requires clients to authorize again.

## Automated security scanning and regression gates (`v0.5.0+`)

Poros enforces repeatable offline and CI security checks across the workspace:

- **Unified security gate (`pnpm security:scan` / `scripts/security-scan.mjs`)**:
  - **Dependency audit**: Runs `pnpm audit` separating production from development dependencies and distinguishing Poros production packages from the untouched Starter Kit workspace (`apps/web`). Critical/high advisories in Poros production dependencies fail CI without suppressing alerts.
  - **Static security rules**: Runs Oxlint security rules (`.oxlintrc.quality.json`) across all Poros `src/` files.
  - **Secret scanning**: Scans tracked and source files for accidental private keys, provider API tokens, Gateway `pgw_` tokens, and high-entropy credential strings.
- **GitHub security automation**:
  - `.github/workflows/codeql.yml` runs CodeQL (`javascript-typescript`, `security-extended`) on pushes, pull requests, and a weekly schedule.
  - `.github/workflows/ci.yml` runs `actions/dependency-review-action@v4` on pull requests alongside `pnpm security:scan`.
  - `.github/dependabot.yml` opens grouped weekly security and maintenance updates for npm and GitHub Actions.
- **Security regression suites**: `apps/gateway/test/security-regression.test.ts` and `apps/mcp-worker/test/security-regression.test.ts` exercise expired/revoked tokens, invalid or tampered delegations, oversized payloads, redirect/Origin validation, scope enforcement, and credential isolation.

Full details and remediation procedures live in [docs/quality/security-scanning.md](quality/security-scanning.md). Automated security gates reduce risk but are **not** a substitute for an independent third-party security audit.

## Reporting a vulnerability

Do not open a public issue that includes tokens, signing keys, or a working bypass. Contact the maintainer listed in `package.json` out of band, or use GitHub private security advisories if that feature is enabled on the repository. Describe the affected version, the trust boundary, and the impact. Leave production credentials out of the report.

This document will say that an independent audit passed only when a report that can be checked is published.
