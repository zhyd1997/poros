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

## Connection scopes and authentication metadata

| Surface                                                                                | Scopes and behavior                                                                                                                                                             |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Authorization server metadata](https://www.rfc-editor.org/rfc/rfc8414.html#section-2) | `poros:read`, `poros:search`, `offline_access` are supported.                                                                                                                   |
| [Protected resource metadata](https://www.rfc-editor.org/rfc/rfc9728.html#section-2)   | Only `poros:read` and `poros:search` govern operations. Credentials travel in the Authorization header.                                                                         |
| Initial 401 without credentials                                                        | `WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search offline_access"`                 |
| Invalid token                                                                          | 401 with `error="invalid_token"` and resource scopes. Refresh an eligible grant before starting a new consent flow.                                                             |
| Insufficient scope                                                                     | 403 with `error="insufficient_scope"`. The read check requests read. Search requires read and search together. Clients should preserve existing grants when requesting step-up. |

[MCP scope selection](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#scope-selection-strategy) gives the initial challenge priority and permits a superset of resource metadata. Poros uses that challenge for establishing a persistent search connection. Its scope list is broader than the minimum for a single read. There is no optional-scope marker in a [Bearer challenge](https://www.rfc-editor.org/rfc/rfc6750.html#section-3). Clients following the challenge may request all three, while clients using resource metadata or their own scope policy may omit offline access. Individual tools require only their operation permissions. [OpenAI authentication guidance](https://developers.openai.com/plugins/build/auth) covers discovery and tool security schemes but does not guarantee a particular client will request offline access.

Poros grants only the scopes approved in browser consent. In the installed `@cloudflare/workers-oauth-provider@1.4.2`, code exchange limits `requestedScope` to the consented grant, optionally narrowed by the token request. Without `offline_access` in that effective set, Poros returns `refreshTokenTTL: 0` and the provider omits the refresh token. Refresh exchanges rotate an existing credential separately under the original grant. Use the newest token and serialize refreshes to avoid reuse detection ([RFC 9700 §4.14](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14)). Clients must register for the refresh grant to use it. The default access lifetime remains 900 seconds.

`poros_get_capabilities` returns the caller’s `scheme` and the host’s `oauthSupported` in structured content and text. The `oauthExtensionBoundary` describes the host. Only OAuth calls use signed Gateway delegation.

| Host and caller              | scheme       | oauthSupported | credentialSource          |
| ---------------------------- | ------------ | -------------- | ------------------------- |
| Worker bearer                | bearer-token | false          | http-authorization-header |
| Worker oauth                 | oauth        | true           | http-authorization-header |
| Worker hybrid, OAuth         | oauth        | true           | http-authorization-header |
| Worker hybrid, legacy Bearer | bearer-token | true           | http-authorization-header |
| stdio Gateway                | bearer-token | false          | runtime-environment       |
| stdio Direct or fixture      | none         | false          | none                      |

See [production verification](#verify-an-existing-oauth-deployment) and [diagnostics](troubleshooting.md#oauth-connection-diagnostics).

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

2. Set the Gateway issuer and audience under `env.production.vars`. Upload the public ring. Deploy the Gateway first. Check its public health reports contract `1.2.0`. Deploy MCP in `bearer` mode and run the Bearer zero-credit smoke with operator-supplied credentials. If this host already uses an operator override, pass that `--config` on every deploy. See [deployment](deployment.md).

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

4. Set `MCP_AUTH_MODE=hybrid` in the operator’s production config. Deploy manually with that same config. Set `POROS_MCP_URL` to the canonical HTTPS resource URL. Discovery smoke performs no registration or search. To check authenticated tool discovery, supply a short-lived `POROS_OAUTH_ACCESS_TOKEN` through the process environment. Hybrid verification also runs the Bearer smoke with a listed legacy principal token. Use a browser and an authorized Agent for interactive consent. A real search requires a separate explicit operator decision and bounded budget. See [deployment verification](deployment.md#g-post-deployment-verification).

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

CI runs the shared OAuth probe suite once through `test:e2e`. Use `test:oauth-browser` locally when debugging consent without the Worker integration path.

## Troubleshooting: CSP form-action and callback chains

Chrome applies the consent document’s `form-action` directive to every hop of a redirect chain that begins as a form POST, and the console cites the original action URL. On the v0.4.0 consent page that policy was `form-action 'self' <callback-origin>`. `POST /authorize` is same-origin, so the credential POST is sent and the worker answers `303` to the registered redirect URI. When that URI is a relay that redirects to a second origin, Chrome cancels the rest of the chain. The DevTools text is:

```text
Sending form data to 'https://<issuer>/authorize' violates the following Content Security Policy directive: "form-action 'self' https://<relay-origin>". The request has been blocked.
```

The POST has already reached the worker. The failure is the later hop. Direct callbacks, including the ChatGPT redirect verified on the previous build, have no second hop, so they complete. A headless Chrome 157 reproduction on this tree showed the same split: the authorize POST carried the credential and a real `Origin`; the relay received a GET with the code and state, no credential, and no `Referer`; the following origin was never requested.

Approve and Deny now return `200` HTML from the canonical origin. A per-response nonce allows one inline script to call `location.replace` with the exact registered redirect URI. A same-tab link is the fallback. That navigation is a new document load, so `form-action` does not follow the client’s later redirects. The consent form allows `form-action 'self'` only. The completion document uses `form-action 'none'`, `script-src` with that nonce, `Cache-Control: no-store`, and `Referrer-Policy: no-referrer`. The Gateway credential remains in the same-origin POST body. It is not copied into the callback URL, the HTML, or logs. The worker checks that the callback is the stored registered URI plus OAuth response parameters (`code`, `state`, `iss`, `error`, `error_description`, `error_uri`) before writing the page. Registered non-OAuth query parameters must match with exact multiset equality. Unexpected non-OAuth parameters and ambiguous response combinations such as both `code` and `error`, or duplicate reserved response keys, are rejected.

## Verify an existing OAuth deployment

On 2026-12-19 the operator observed a production Gemini `mcp.oauth.token.refreshed` event with HTTP 200 followed by successful MCP calls. The observed ChatGPT request asked for read and search only, matching the old initial challenge. That explains eligibility for an access token alone and could explain repeated authorization. It does not establish how ChatGPT chose its scopes or handles renewal. Offline tests simulate discovery, consent, expiry, rotation and a subsequent mock search. Live validation of the new build is pending for both clients.

### Owner deployment

Only the MCP Worker needs deployment for these fixes. Gateway contract 1.2.0, secrets, runtime settings, KV, Durable Object schema and migration history are unchanged. Existing grants remain valid. The repository's named production environment defaults to Bearer and omits OAuth bindings. **Use the existing operator configuration** containing the actual issuer, auth mode, delegation settings, rate limits, service binding, OAuth KV and Durable Object bindings and migrations. In this example it is `apps/mcp-worker/wrangler.production.local.jsonc`. Adjust the filename to the private config in use. Keep its version label in sync with the release. Never substitute the local storage placeholder.

From the repository root, build and record the current production version ID for rollback. Inspect the dry run for the expected bindings before proceeding.

```sh
pnpm install --frozen-lockfile
pnpm --filter "@workspace/mcp-worker^..." build
export MCP_CONFIG="$PWD/apps/mcp-worker/wrangler.production.local.jsonc"
pnpm --filter @workspace/mcp-worker exec wrangler deployments list --env production --config "$MCP_CONFIG"
pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production --config "$MCP_CONFIG" --outdir dist
```

Deploy only after confirming the configuration.

```sh
pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production --config "$MCP_CONFIG"
```

### Discovery and live clients

Replace the example origin with the configured HTTPS issuer. These probes use no credentials and perform no search.

```sh
export MCP_ORIGIN=https://mcp.example.com
export POROS_MCP_URL="$MCP_ORIGIN/mcp"
curl -sS -D - -o /dev/null -X POST "$POROS_MCP_URL"
curl -fsS "$MCP_ORIGIN/.well-known/oauth-protected-resource/mcp"
curl -fsS "$MCP_ORIGIN/.well-known/oauth-authorization-server"
env -u POROS_OAUTH_ACCESS_TOKEN pnpm --filter @workspace/mcp-worker smoke:oauth
```

1. Check the 401 challenge and both documents against the [scope table](#connection-scopes-and-authentication-metadata). A discovery `token_missing` is expected.
2. In ChatGPT, disconnect the existing Poros connection and reconnect the same canonical URL using OAuth and DCR. This one-time step lets an access-token-only connection request a new grant. Do not revoke unrelated grants. Check only the scope names and S256 method. Avoid recording URLs, codes, state, cookies, headers or credentials.
3. For a persistent connection expect `poros:read poros:search offline_access` and **Discover Poros tools**, **Search job opportunities**, **Maintain connection**. Check the callback host and issuer before approving. If the last permission is missing, record the scope selection. Reconnecting cannot force a client to request it.
4. Check sanitized Worker events for `mcp.oauth.token.issued`, status 200, `oauthGrantType=authorization_code`, `refreshTokenIssued=true`, `offlineAccessGranted=true` and `accessTokenExpiresIn=900` by default. Call `poros_get_capabilities` and check the table above, including `required=true`. Call `poros_list_providers` to verify Gateway access without a paid search.
5. Keep the connection open through the reported lifetime. Repeat the calls and look for `mcp.oauth.token.refreshed`, status 200, `oauthGrantType=refresh_token`, a rotated token indicated by `refreshTokenIssued=true` and successful authenticated POSTs without a new consent. Clients may refresh proactively or on the next call.
6. Repeat in Gemini, first checking that an existing refresh-enabled connection still renews. Use a fresh connection to check discovery and consent. Authenticated GET or DELETE can return 405 with `Allow: POST`. Confirm no associated Gateway requests in sampled traces.
7. In hybrid or Bearer mode, supply the existing scoped `POROS_GATEWAY_TOKEN` through a secure environment and set `POROS_GATEWAY_URL` to the Gateway origin. Run `POROS_SMOKE_ENABLE_REAL_SEARCH=false pnpm smoke:mcp-production` with `POROS_MCP_URL` still set. Confirm the expected Bearer row using `poros_get_capabilities`. In OAuth-only mode a legacy credential should be rejected.

### Patch rollback

Set `PREVIOUS_VERSION_ID` to the single known-good OAuth-enabled Worker version recorded above. Confirm the target in Wrangler, preserve storage and signing keys, and repeat discovery and authenticated probes. The previous challenge omits offline access, so the updated smoke assertion will intentionally fail against that version. Use the previous smoke script or inspect the header manually.

```sh
pnpm --filter @workspace/mcp-worker exec wrangler rollback "$PREVIOUS_VERSION_ID" --env production --config "$MCP_CONFIG"
```

## Authorization UI (v0.4.1)

Consent, completion, and browser error markup live under `apps/mcp-worker/src/ui/`. Presentation is separated from OAuth protocol logic in `oauth.ts`. The surfaces use system fonts, a neutral light/dark palette, and no external fonts, analytics, or icon CDNs. Footer links point only at existing Poros documentation and the GitHub repository, with `noreferrer`.

Credential field name remains `credential`. Decision values remain `approve` and `deny`. Cancel keeps `formnovalidate` so native required-field validation does not block denial.

After an invalid token, the one-time consent handle may already be consumed. The HTML error page instructs the user to restart from the requesting application rather than resubmitting the same page.

GET failures, including a PKCE method other than S256, still use `303`. Those navigations are not form submissions. Bearer authentication is unchanged: with `MCP_AUTH_MODE=bearer`, the OAuth routes stay disabled.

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

## Unsupported MCP methods

The stateless endpoint accepts POST. [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) specifies 405 for GET and DELETE in backward compatibility handling. Poros still checks Origin, rate limits and authentication first. Missing or invalid credentials can return 401, a disallowed Origin returns 403 and throttling returns 429. Authenticated GET and DELETE return 405 with `Allow: POST`.

For OAuth, the Worker keeps the request deadline, the Durable Object revocation check, KV verification, audience, expiry and read scope checks. The verified principal supplies the audit identity. No operation can run, so a valid OAuth request now returns 405 even if Gateway health, contract or principal checks would have failed. There is no Gateway request ID in this case. POST still verifies delegation and current Gateway principal policy. Legacy Bearer authentication, including in hybrid mode, needs the Gateway capabilities call to verify credentials and revocation. Its Gateway errors still propagate.

The same local Service Binding transport and constructor spy measured each valid GET or DELETE before and after the change.

| Count                                                                             | OAuth before | OAuth after | Legacy Bearer before and after |
| --------------------------------------------------------------------------------- | -----------: | ----------: | -----------------------------: |
| OAuthState.active                                                                 |            1 |           1 |                              0 |
| Gateway health                                                                    |            1 |           0 |                              0 |
| Gateway capabilities                                                              |            1 |           0 |                              1 |
| Service Binding requests (health + capabilities)                                  |            2 |           0 |                              1 |
| GatewayClient constructions                                                       |            2 |           0 |                              1 |
| Upstream provider executions                                                      |            0 |           0 |                              0 |
| Total counted operations (active + binding requests + constructions + executions) |            5 |           1 |                              2 |

The total counts each binding request once and excludes unchanged KV, cryptography, middleware and rate limiting. The local counts do not predict production latency. Skipping the remaining authentication work would change revocation, discovery or error behavior.
