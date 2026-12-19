# Remote MCP authorization and operations

## Architecture decision

The MCP Worker serves one canonical resource, the issuer origin followed by `/mcp`. It hosts the authorization server from `@cloudflare/workers-oauth-provider@1.4.2` beside the existing stateless Hono MCP routes. No extra HTTP hop or separate authorization Worker is needed. The library implements registration, client authentication, consent transactions, code exchange, token encryption and refresh. Poros supplies entitlement verification, scope checks, storage consistency and Gateway delegation. [Cloudflare authorization guide](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/)

1. A client discovers `/.well-known/oauth-protected-resource/mcp` from the HTTP challenge, obtains the issuer metadata and registers its exact HTTPS callbacks at `/oauth/register`. The same connection can reuse its assigned client ID. Registration alone creates no principal or quota. DCR is the compatibility choice for this release. CIMD, arbitrary metadata fetching, OIDC claims and public plugin distribution are deferred. [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
2. The browser opens `/authorize` with S256 PKCE. The consent page shows the Poros wordmark, a “Connect to Poros” heading, the self-reported client name, the full callback host, and only the scopes that were requested, with human-readable permission labels (`Discover Poros tools`, `Search job opportunities`, `Maintain connection`) and technical scope identifiers as secondary metadata. Dynamically registered client names are treated as unverified metadata. The user may Cancel (`decision=deny`) without a credential, or Authorize (`decision=approve`) after entering their **Poros Access Token** (the existing Gateway principal token) on the canonical Poros origin. The Worker verifies ownership through the read-only Gateway capabilities call and discards the credential. A shared principal represents shared entitlement. Give individual users separate principals when individual attribution matters. Never reassign a principal ID to a different owner.

   Consent HTML uses `Referrer-Policy: same-origin`. Native form POSTs therefore send a real same-origin `Origin` header that passes strict CSRF checks. `no-referrer` on that page would make Chrome send `Origin: null`, which Poros rejects with `403 ORIGIN_NOT_ALLOWED`. Approve and Cancel answer on that same origin with a completion page (“Authorization approved” or “Authorization cancelled”). The page opens the exact registered redirect URI with `location.replace` under `Referrer-Policy: no-referrer`, so the authorization code and state are not placed on a `Referer`. Styles are authorized with a deterministic CSP `style-src` hash. Null and unrelated origins remain rejected. Do not allow null or wildcard origins. Browser-facing failures classify authentication, authorization, rate-limit, timeout, and temporary Gateway issues separately and tell the user to restart from the requesting application; machine OAuth endpoints keep JSON `access_denied` (or other existing JSON codes) with the authenticator status.

3. The Agent exchanges its single-use code at `/oauth/token`. Poros enforces a five-minute code lifetime. `poros:read` permits MCP initialization, provider and tool discovery, and validation. `poros:search` additionally permits bounded execution, including expansion when Gateway policy permits it. Request `offline_access` to receive a refresh token. Use the same token endpoint with the RFC 7009 revocation form to revoke an access token or revoke a grant using its refresh token.
4. MCP verifies the access token for the canonical resource, checks its expiry and scopes, then signs each internal request with ECDSA P-256/SHA-256. A public issuer accepts the token only when the request origin and path are exactly that resource. A loopback issuer also accepts `/mcp` when local Wrangler rewrites the request onto its internal address. The claims bind issuer, Gateway audience, principal ID, key ID, method, provider path, SHA-256 digest of the raw wire request body, and expiration. The MCP Worker mints delegations with a 25-second default TTL (capped by the access token and remaining MCP deadline), leaving 5 seconds of forward clock-skew headroom below the Gateway’s strict 30-second verification ceiling. Gateway verifies the signature using a local public key ring. Every execution reloads the current principal policy and passes through the existing provider authorization, rate limiting, quota reservation and secret resolution. Keep HTTP access logs and tracing configured to exclude authorization headers, bodies and OAuth query strings. A stolen delegation can be replayed for the same request during its brief lifetime. TLS or a Service Binding protects that hop.

Field names, which Worker owns them, and the Wrangler inheritance rule are in [Configuration](configuration.md). Failure signatures are in [Troubleshooting](troubleshooting.md). Controls and disclosure are in [Security](security.md).

## What the implementation supports

| Capability                                                                   | Status                                                   |
| ---------------------------------------------------------------------------- | -------------------------------------------------------- |
| OAuth discovery, S256 PKCE, authorization code, refresh, RFC 7009 revocation | Implemented                                              |
| Dynamic client registration for public HTTPS clients                         | Implemented. Registration creates no principal           |
| Consent against an existing Gateway principal                                | Implemented                                              |
| Bearer tokens on MCP                                                         | Implemented. Default when `MCP_AUTH_MODE` is unset       |
| Hybrid Bearer plus OAuth                                                     | Implemented. Legacy digest list, then Gateway validation |
| Signed Gateway delegation                                                    | Implemented on contract `1.2.0`                          |
| Client ID Metadata Documents, OIDC claims, separate authorization Worker     | Not implemented                                          |

Protected-resource metadata (`/.well-known/oauth-protected-resource/mcp`) advertises `scopes_supported: ["poros:read", "poros:search"]` and `bearer_methods_supported: ["header"]`. The authorization server (`/.well-known/oauth-authorization-server`) advertises `scopes_supported: ["poros:read", "poros:search", "offline_access"]`. The initial `401` `WWW-Authenticate` challenge on `/mcp` advertises `scope="poros:read poros:search offline_access"` so clients that follow the MCP Scope Selection Strategy (initial challenge scope before protected-resource fallback) can discover both resource execution permissions and `offline_access` for refresh tokens.

`offline_access` remains separate from resource execution permissions:

- Protected-resource metadata lists only resource permissions (`poros:read`, `poros:search`).
- Runtime `403 insufficient_scope` challenges request only the resource permissions required for the operation (`poros:read` or `poros:read poros:search`) and never force `offline_access`.
- Consent displays `offline_access` (`Maintain connection`) only when the client explicitly requests it, explains that the client may obtain new access tokens without repeated manual authorization and that the user can revoke the authorization, and never silently grants refresh tokens when `offline_access` is omitted.
- Clients that omit `offline_access` receive access-token-only grants (`refreshTokenIssued: false`) and can still initialize, discover tools, validate requests, and execute authorized searches until the access token expires.
- Clients that still request only `poros:read` keep working for initialize, capability discovery, provider listing, and validation; `poros_search` continues to return `403` with `insufficient_scope` until the user approves `poros:search`.

## OAuth authorization

```mermaid
sequenceDiagram
  participant Client
  participant Browser
  participant MCP as MCP_Worker
  participant GW as Gateway
  Client->>MCP: POST /mcp without a token
  MCP-->>Client: 401 and protected-resource metadata
  Client->>MCP: GET authorization-server metadata
  Client->>MCP: POST /oauth/register
  MCP-->>Client: client_id
  Client->>Browser: Open /authorize with S256 PKCE
  Browser->>MCP: GET /authorize
  MCP-->>Browser: Consent page, Referrer-Policy same-origin
  Browser->>MCP: POST Poros Access Token and approve
  MCP->>GW: GET /v1/capabilities with that token
  GW-->>MCP: Principal policy, token discarded
  MCP-->>Browser: Same-origin completion page, then client redirect
  Browser->>Client: Authorization code
  Client->>MCP: POST /oauth/token with code and PKCE verifier
  MCP-->>Client: Access token, refresh token if offline_access
```

Deny consent returns the client through an error redirect and does not call the Gateway. Codes last five minutes. The Durable Object marks a code pending, then consumes it inside the exchange.

## Authenticated MCP tool call

```mermaid
sequenceDiagram
  participant Client
  participant MCP as MCP_Worker
  participant GW as Gateway
  Client->>MCP: POST /mcp, Bearer access token
  MCP->>MCP: Resource, ledger, expiry, poros:read
  MCP->>GW: GET /v1/capabilities, Poros-Delegation
  GW-->>MCP: Current principal policy
  Client->>MCP: tools/call poros_search
  MCP->>GW: POST /v1/providers/id/execute, Poros-Delegation
  GW->>GW: Signature, issuer, audience, body hash, allowlist, quota
  GW-->>MCP: Provider result
  MCP-->>Client: MCP tool result
```

`poros:search` is required before the execute call. Contract `1.2.0` is required on this path. A Bearer client uses the next diagram instead and does not mint a delegation.

## MCP Worker to Gateway delegation

```mermaid
sequenceDiagram
  participant MCP as MCP_Worker
  participant GW as Gateway
  MCP->>MCP: Sign iss, aud, sub, kid, method, path, body hash, scope, exp
  MCP->>GW: Authorization Poros-Delegation
  GW->>GW: Public key ring, no private d parameter
  GW-->>MCP: Accept or 401
```

`exp` is minted at 25 seconds by default (never exceeding the Gateway’s 30-second verification ceiling, the access token expiry, or the remaining MCP deadline). `GET /v1/capabilities` uses scope `poros:read`. Execute uses `poros:search` and `POST /v1/providers/<providerId>/execute`.

## Bearer authentication

```mermaid
sequenceDiagram
  participant Client
  participant MCP as MCP_Worker
  participant GW as Gateway
  Client->>MCP: POST /mcp, Bearer principal token
  MCP->>GW: GET /v1/capabilities, same Bearer token
  GW->>GW: SHA-256 against GATEWAY_PRINCIPALS_JSON
  GW-->>MCP: Capabilities for this request only
  MCP-->>Client: MCP response
```

`oauth` mode does not accept that principal token on `/mcp`. The token still works in the consent form. `hybrid` accepts it on `/mcp` only when `MCP_LEGACY_TOKEN_DIGESTS` contains its SHA-256 digest (compared in constant time), and then runs the same Gateway check. A failed OAuth validation does not fall through.

## Modes and storage

| Operator setting   | Legacy Gateway bearer                          | OAuth access token | Gateway transport        |
| ------------------ | ---------------------------------------------- | ------------------ | ------------------------ |
| `bearer` or absent | Accepted                                       | Rejected           | Service Binding or HTTPS |
| `oauth`            | Rejected at MCP                                | Accepted           | Service Binding or HTTPS |
| `hybrid`           | Exact configured digest and Gateway validation | Accepted           | Service Binding or HTTPS |

The principal token remains usable as browser proof of entitlement in OAuth-only mode. Local stdio and CLI use their existing credentials. Hybrid dispatch checks the operator’s legacy digest list once. An OAuth validation failure ends the request.

| Binding or variable                                | Owner and purpose                                                                                           |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `OAUTH_KV`                                         | MCP environment-specific KV for provider registrations, encrypted grant properties, codes and token records |
| `OAUTH_STATE`                                      | MCP SQLite Durable Object class `OAuthState`, one coordinator per environment, migration `oauth-v1`         |
| `MCP_OAUTH_ISSUER`                                 | Canonical HTTPS origin with no trailing slash, identical to `GATEWAY_DELEGATION_ISSUER`                     |
| `MCP_DELEGATION_AUDIENCE`                          | Environment-specific Gateway identifier, identical to `GATEWAY_DELEGATION_AUDIENCE`                         |
| `MCP_DELEGATION_PRIVATE_JWK`, `MCP_DELEGATION_KID` | Worker secret holding a private P-256 JWK and a variable identifying its verifier key                       |
| `GATEWAY_DELEGATION_KEYS`                          | JSON object mapping accepted key IDs to public P-256 JWKs                                                   |
| `MCP_LEGACY_TOKEN_DIGESTS`                         | Hybrid-only comma-separated lowercase SHA-256 digests of permitted legacy tokens                            |
| `MCP_OAUTH_ACCESS_TTL`, `MCP_OAUTH_REFRESH_TTL`    | Seconds, default 900 and 2,592,000 respectively. Minimum 60, maxima 3,600 and 2,592,000                     |
| `MCP_OAUTH_DCR_DAILY_LIMIT`, `MCP_OAUTH_DCR_PER_CALLER_DAILY_LIMIT` | Optional UTC-day DCR admission caps (integers 1–1000); defaults are 100 global and 20 per verified `cf-connecting-ip` |
| Existing MCP and Gateway rate-limit bindings       | Pre-authentication IP limits, principal limits and operation limits remain required                         |

KV replication may briefly delay recognition of a new client or grant. The DO checks a positive allowlist of hashed credentials, serializes conflicting exchanges per authorization code or token family without blocking read-only `/mcp` allowlist lookups on KV I/O, records code consumption, retains every rotated refresh token hash until grant expiry for full-history reuse detection (authenticating the client first, then revoking the entire token family in both SQLite and `OAUTH_KV` on any post-rotation replay while tolerating simultaneous in-flight refresh races without revoking the winner), and fences revocation before responding. Expired ledger entries are ineligible even before alarm cleanup. Registrations have a renewable 90-day TTL and enforce metadata validation (including rejecting control characters in redirect URIs) before applying the per-IP cap (default 20/UTC day for verified `cf-connecting-ip` callers) and global admission cap (default 100/UTC day). Losing an exchange response after rotation completes can still require new browser consent because Poros enforces single-use refresh even during the provider’s previous-token retry window. State or key loss requires reauthorization. Disabling a principal blocks new Gateway execution even if the Agent still holds tokens.

The single coordinator limits throughput and is an availability dependency. Monitor authorization latency, storage growth, token events (`mcp.oauth.token.issued`, `mcp.oauth.token.refreshed`, `mcp.oauth.token.revoked`, `mcp.oauth.refresh_replay_revoked`, `mcp.oauth.refresh_concurrent_conflict`), 429s (`mcp.oauth.rate_limited`), OAuth errors (`mcp.oauth.error`), delegation rejections (`mcp.oauth.delegation_rejected`), and storage 503s (`mcp.oauth.storage_unavailable`, `mcp.oauth.unavailable`). Separate development and production KV, DO instances, signing keys, issuers and audiences. Store provider API keys only in the Gateway’s existing credential bindings.

## Manual rollout

Run from the repository root. Use the real environment configuration from your operator workspace. The checked-in examples contain placeholders. Obtain the canonical external MCP URL and Gateway audience before generating grants.

1. Generate a P-256 keypair on a trusted operator machine. This command writes new files with owner-only permissions in the specified private directory. Set `POROS_KEY_DIR` to an existing directory outside the repository.

   ```sh
   node --input-type=module <<'JS'
   import {generateKeyPairSync} from 'node:crypto'
   import {writeFileSync} from 'node:fs'
   import {join} from 'node:path'
   const dir = process.env.POROS_KEY_DIR
   const {privateKey,publicKey} = generateKeyPairSync('ec',{namedCurve:'P-256'})
   for (const [name,value] of [['private.jwk',privateKey.export({format:'jwk'})],['public-ring.json',{v1:publicKey.export({format:'jwk'})}]]) {
     writeFileSync(join(dir,name), JSON.stringify(value), {flag:'wx',mode:0o600})
   }
   JS
   ```

2. Set the Gateway issuer and audience under `env.production.vars`. Upload the public ring. Deploy the Gateway first. Check its public health reports contract `1.2.0`. Deploy MCP in `bearer` mode and run the existing zero-credit smoke with operator-supplied credentials.

   ```sh
   pnpm --filter @workspace/gateway exec wrangler secret put GATEWAY_DELEGATION_KEYS --env production < "$POROS_KEY_DIR/public-ring.json"
   pnpm --filter @workspace/gateway exec wrangler deploy --env production
   pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
   pnpm smoke:mcp-production
   ```

3. Provision OAuth storage and upload the private key. A production dry run warns that top-level `OAUTH_KV`, `OAUTH_STATE`, and `MCP_OAUTH_ISSUER` are not inherited. That warning is expected while MCP stays in Bearer mode: do not copy the local placeholder issuer, and do not add the Durable Object migration until this step. Add the created KV binding, the `OAUTH_STATE` Durable Object, and the `oauth-v1` SQLite migration to `env.production`, using the MCP Wrangler example as the shape. Add `MCP_OAUTH_ISSUER`, `MCP_DELEGATION_AUDIENCE`, and `MCP_DELEGATION_KID=v1`. Upload the permitted legacy digest list from the same operator-controlled inventory as `GATEWAY_PRINCIPALS_JSON`. Review the dry-run binding inventory before enabling hybrid.

   ```sh
   pnpm --filter @workspace/mcp-worker exec wrangler kv namespace create OAUTH_KV --env production
   pnpm --filter @workspace/mcp-worker exec wrangler secret put MCP_DELEGATION_PRIVATE_JWK --env production < "$POROS_KEY_DIR/private.jwk"
   pnpm --filter @workspace/mcp-worker exec wrangler secret put MCP_LEGACY_TOKEN_DIGESTS --env production
   pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production
   ```

4. Set `MCP_AUTH_MODE=hybrid` in the operator’s production config. Deploy manually. Set `POROS_MCP_URL` to the canonical HTTPS resource URL. Discovery smoke performs no registration or search. To check authenticated tool discovery, supply a short-lived `POROS_OAUTH_ACCESS_TOKEN` through the process environment. Use a browser and an authorized Agent for interactive consent. A real search requires a separate explicit operator decision and bounded budget.

   ```sh
   pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
   pnpm --filter @workspace/mcp-worker smoke:oauth
   pnpm smoke:mcp-production
   ```

## Production ChatGPT check

The operator reported on 2026-12-11 that a production MCP deployment completed ChatGPT OAuth, including Dynamic Client Registration, and that ChatGPT then executed a real job search. This document records that report. Re-running a paid search is not part of documentation review. ChatGPT Work was not a separate recorded check. Other clients are listed in [the compatibility matrix](agents/README.md).

## Consent Origin hotfix (v0.4.0)

Production ChatGPT browser consent failed after submitting the Gateway principal token with `403 ORIGIN_NOT_ALLOWED`. Chrome sends `Origin: null` for native HTML form POSTs when the consent document uses `Referrer-Policy: no-referrer`. Poros keeps strict same-origin validation and does not accept null or wildcard origins.

Deploy the MCP Worker build that sets consent HTML to `Referrer-Policy: same-origin`. No credential rotation, Gateway change, or binding change is required. Do not deploy automatically from this tree; an operator must run the production deploy explicitly. Callback delivery after Approve or Deny is the completion page in the troubleshooting section below. The same-origin Referrer-Policy on the consent document remains required.

Offline checks:

```sh
pnpm --filter @workspace/mcp-worker test
pnpm --filter @workspace/mcp-worker test:oauth-browser
pnpm --filter @workspace/mcp-worker test:e2e
```

## Troubleshooting: CSP form-action and callback chains

Chrome applies the consent document’s `form-action` directive to every hop of a redirect chain that begins as a form POST, and the console cites the original action URL. On the v0.4.0 consent page that policy was `form-action 'self' <callback-origin>`. `POST /authorize` is same-origin, so the credential POST is sent and the worker answers `303` to the registered redirect URI. When that URI is a relay that redirects to a second origin, Chrome cancels the rest of the chain. The DevTools text is:

```text
Sending form data to 'https://<issuer>/authorize' violates the following Content Security Policy directive: "form-action 'self' https://<relay-origin>". The request has been blocked.
```

The POST has already reached the worker. The failure is the later hop. Direct callbacks, including the ChatGPT redirect verified on the previous build, have no second hop, so they complete. A headless Chrome 157 reproduction on this tree showed the same split: the authorize POST carried the credential and a real `Origin`; the relay received a GET with the code and state, no credential, and no `Referer`; the following origin was never requested.

Approve and Deny now return `200` HTML from the canonical origin. A per-response nonce allows one inline script to call `location.replace` with the exact registered redirect URI. A same-tab link is the fallback. That navigation is a new document load, so `form-action` does not follow the client’s later redirects. The consent form allows `form-action 'self'` only. The completion document uses `form-action 'none'`, `script-src` with that nonce, `Cache-Control: no-store`, and `Referrer-Policy: no-referrer`. The Gateway credential remains in the same-origin POST body. It is not copied into the callback URL, the HTML, or logs. The worker checks that the callback is the stored registered URI plus OAuth response parameters (`code`, `state`, `iss`, `error`, `error_description`, `error_uri`) before writing the page. Registered non-OAuth query parameters must match with exact multiset equality. Unexpected non-OAuth parameters and ambiguous response combinations such as both `code` and `error`, or duplicate reserved response keys, are rejected.

## OAuth connection persistence, telemetry, and metadata (v0.5.2)

### Why some MCP clients required repeated reauthorization

Poros issues short-lived access tokens (default 900 seconds) and issues a refresh token only when the explicitly approved authorization grant includes `offline_access`.

- **Observed Gemini behavior (2026-12-19)**: Live Gemini connections requested `offline_access` and performed a live `refresh_token` exchange against production (`mcp.oauth.token.refreshed`, `status: 200`, `oauthGrantType: "refresh_token"`), followed by successful MCP calls.
- **Observed ChatGPT behavior (2026-12-19)**: A live ChatGPT authorization request sent `scope=poros:read+poros:search` without `offline_access`, matching the pre-v0.5.2 initial `401` `WWW-Authenticate` challenge (`scope="poros:read poros:search"`). Because `offline_access` was absent, Poros issued an access-token-only grant with no refresh token. A strongly supported hypothesis is that ChatGPT follows the initial `WWW-Authenticate` `scope` literally without automatically appending `offline_access` from authorization-server metadata; live ChatGPT reauthorization behavior after v0.5.2 must still be verified directly against production rather than inferred from simulated tests.

In v0.5.2, the initial `401` `WWW-Authenticate` challenge on `/mcp` advertises `scope="poros:read poros:search offline_access"` while keeping protected-resource metadata (`scopes_supported: ["poros:read", "poros:search"]`) and `403 insufficient_scope` challenges restricted to resource execution permissions.

Existing valid grants remain usable until their access token expires. Existing connections that were authorized without `offline_access` will need a one-time disconnect and reconnect after deploying the v0.5.2 MCP Worker so the client can re-read the initial challenge and explicitly request `offline_access` at consent.

### Verifying token issuance and refresh in Worker logs

Successful `/oauth/token` responses emit secret-free diagnostic fields derived from the authoritative token response:

- **Authorization code with refresh token** (`mcp.oauth.token.issued`): `status: 200`, `oauthGrantType: "authorization_code"`, `refreshTokenIssued: true`, `accessTokenExpiresIn: 900`, `offlineAccessGranted: true`.
- **Authorization code without refresh token** (`mcp.oauth.token.issued`): `status: 200`, `oauthGrantType: "authorization_code"`, `refreshTokenIssued: false`, `accessTokenExpiresIn: 900`, `offlineAccessGranted: false`.
- **Automatic refresh exchange** (`mcp.oauth.token.refreshed`): `status: 200`, `oauthGrantType: "refresh_token"`, `refreshTokenIssued: true`, `accessTokenExpiresIn: 900`, `offlineAccessGranted: true`.
- **Initial unauthenticated discovery probe** (`mcp.oauth.unauthorized`): `status: 401`, `oauthCategory: "protected-resource"`, `oauthReason: "token_missing"`. This is expected at the start of OAuth discovery and should be distinguished from genuine failures (`token_expired`, `token_invalid_or_expired`, `token_inactive_or_revoked`, `delegation_rejected`).

See the [OAuth connection persistence troubleshooting table](troubleshooting.md#oauth-connection-persistence-and-telemetry) for every failure reason and operator action.

### Authentication capability metadata (`poros_get_capabilities`)

`poros_get_capabilities` reports both the caller's active authentication `scheme` and whether the enclosing host supports OAuth (`oauthSupported`):

| Host configuration | `scheme` | `oauthSupported` |
| --- | --- | --- |
| MCP Worker `bearer` | `bearer-token` | `false` |
| MCP Worker `oauth` | `oauth` | `true` |
| MCP Worker `hybrid`, OAuth caller | `oauth` | `true` |
| MCP Worker `hybrid`, Bearer caller | `bearer-token` | `true` |
| Local stdio Gateway | `bearer-token` | `false` |
| Local stdio Direct | `none` | `false` |
| Offline fixture | `none` | `false` |

### Unsupported HTTP methods (`GET` / `DELETE /mcp`)

Poros serves a stateless Streamable HTTP MCP endpoint that accepts `POST` only. Clients probing `GET /mcp` or `DELETE /mcp` receive `405 METHOD_NOT_ALLOWED` with `Allow: POST` after Origin, rate-limit, and authentication verification. For OAuth-authenticated `GET` / `DELETE` requests, v0.5.2 verifies the OAuth access token locally (resource match, `OAuthState.active` revocation check, token decryption, audience, expiry, and `poros:read` scope) and returns `405` without calling Gateway `/health` or `/v1/capabilities`. Bearer-authenticated `GET` / `DELETE` requests still verify the credential via Gateway `/v1/capabilities` because the MCP Worker does not store `GATEWAY_PRINCIPALS_JSON`.

## OAuth scope discovery for Gemini-class clients (v0.4.2)

Before v0.4.2, protected-resource metadata advertised only `poros:read`, and the initial MCP challenge requested only that scope. ChatGPT still requested search during authorization. Clients that follow discovery literally, such as the observed Google Gemini connector, could approve `poros:read` and `offline_access` only, then receive HTTP 403 on `poros_search` because step-up was not completed.

After deploying the MCP Worker build for v0.4.2:

1. Disconnect the Gemini (or similar) MCP connection.
2. Reconnect so the client re-reads protected-resource metadata and the `401` challenge.
3. On consent, confirm **Discover Poros tools**, **Search job opportunities**, and **Maintain connection** when the client requests all three supported scopes.
4. Call `poros_get_capabilities` and then `poros_search`.

Existing ChatGPT connections that already hold `poros:search` do not need reauthorization. Read-only access tokens remain valid for discovery and receive `mcp.oauth.insufficient_scope` with `missingScope=poros:search` in Cloudflare Worker logs when search is attempted. Operators can filter that event separately from `mcp.oauth.unauthorized`, `mcp.auth.forbidden`, `mcp.origin.rejected`, and `mcp.rate_limit.*`.

Deploy only the MCP Worker. No secret, binding, Gateway, or credential change is required. Do not deploy automatically from this tree.

```sh
pnpm --filter @workspace/mcp-worker test
pnpm --filter @workspace/mcp-worker test:oauth-browser
pnpm --filter @workspace/mcp-worker test:e2e
pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production
pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
```

## Authorization UI (v0.4.1)

Consent, completion, and browser error markup live under `apps/mcp-worker/src/ui/`. Presentation is separated from OAuth protocol logic in `oauth.ts`. The surfaces use system fonts, a neutral light/dark palette, and no external fonts, analytics, or icon CDNs. Footer links point only at existing Poros documentation and the GitHub repository, with `noreferrer`.

Credential field name remains `credential`. Decision values remain `approve` and `deny`. Cancel keeps `formnovalidate` so native required-field validation does not block denial.

After an invalid token, the one-time consent handle may already be consumed. The HTML error page instructs the user to restart from the requesting application rather than resubmitting the same page.

GET failures, including a PKCE method other than S256, still use `303`. Those navigations are not form submissions. Bearer authentication is unchanged: with `MCP_AUTH_MODE=bearer`, the OAuth routes stay disabled.

A local multi-hop stand-in is not a live Google or Gemini connection. Do not treat this build as compatible with a Google client until an operator completes one. After deploy, repeat the existing ChatGPT consent with a Gateway principal token.

Deploy only the MCP Worker. No secret, binding, Gateway, or credential change is required. Do not deploy automatically from this tree.

```sh
pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
```

Consent pages already open from the previous build can still receive a `303`. Start those attempts again after the new worker is serving `/authorize`.

Offline checks:

```sh
pnpm --filter @workspace/mcp-worker test
pnpm --filter @workspace/mcp-worker test:oauth-browser
pnpm --filter @workspace/mcp-worker test:e2e
```

## Rotation and rollback

Install the new public key alongside the current verifier, switch the MCP private key and key ID together, verify a signed request, and remove the prior verifier after rollout propagation and the final 30-second delegation lifetime. Treat signing-key compromise as Gateway impersonation within enabled principals’ policies. Remove that verifier immediately. Rotate hybrid digest configuration in conjunction with Gateway bearer rotation.

To disable OAuth, deploy MCP with `MCP_AUTH_MODE=bearer`, check the Bearer smoke and remove the Gateway verifier ring when all OAuth MCP instances have drained. Keep the OAuth namespaces during the rollback window. To restore v0.3.4 behavior after a DO migration, prefer a forward deployment retaining the DO class and migration history in Bearer mode. A historical Workers rollback can be refused across a DO migration. Restore the old principal JSON shape before restoring an older Gateway. Destroying storage invalidates connections and can require clients to register again. [Gateway rollback procedure](gateway/operations.md)
