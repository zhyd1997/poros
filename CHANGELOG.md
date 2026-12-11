# Changelog

Poros records release notes in this file and keeps the evidence report in `docs/release-0.4.0.md`. Versions below refer to the root `package.json` version. This repository has no published git tag for `0.4.0`. Publishing a tag or a GitHub Release is a separate operator step.

Application packages that implement search, MCP, and the Gateway are `0.4.0`. `apps/web`, `packages/db`, `packages/ui`, and `packages/typescript-config` remain `0.7.1` because they are starter-kit workspaces, not the search product.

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
