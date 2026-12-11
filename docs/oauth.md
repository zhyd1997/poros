# Remote MCP authorization and operations

## Architecture decision

The MCP Worker serves one canonical resource, the issuer origin followed by `/mcp`. It hosts the authorization server from `@cloudflare/workers-oauth-provider@1.4.2` beside the existing stateless Hono MCP routes. No extra HTTP hop or separate authorization Worker is needed. The library implements registration, client authentication, consent transactions, code exchange, token encryption and refresh. Poros supplies entitlement verification, scope checks, storage consistency and Gateway delegation. [Cloudflare authorization guide](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/)

1. A client discovers `/.well-known/oauth-protected-resource/mcp` from the HTTP challenge, obtains the issuer metadata and registers its exact HTTPS callbacks at `/oauth/register`. The same connection can reuse its assigned client ID. Registration alone creates no principal or quota. DCR is the compatibility choice for this release. CIMD, arbitrary metadata fetching, OIDC claims and public plugin distribution are deferred. [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
2. The browser opens `/authorize` with S256 PKCE. It displays the self-reported client name, callback host and requested scopes. The user may deny, or approve using their existing Gateway credential on the canonical Poros origin. The Worker verifies ownership through the read-only Gateway capabilities call and discards the credential. A shared principal represents shared entitlement. Give individual users separate principals when individual attribution matters. Never reassign a principal ID to a different owner.

   Consent HTML uses `Referrer-Policy: same-origin`. Native form POSTs therefore send a real same-origin `Origin` header that passes strict CSRF checks. `no-referrer` on that page would make Chrome send `Origin: null`, which Poros rejects with `403 ORIGIN_NOT_ALLOWED`. Approve and Deny answer on that same origin with a completion page. The page opens the exact registered redirect URI with `location.replace` under `Referrer-Policy: no-referrer`, so the authorization code and state are not placed on a `Referer`. Null and unrelated origins remain rejected. Do not allow null or wildcard origins.
3. The Agent exchanges its single-use code at `/oauth/token`. Poros enforces a five-minute code lifetime. `poros:read` permits MCP initialization, provider and tool discovery, and validation. `poros:search` additionally permits bounded execution, including expansion when Gateway policy permits it. Request `offline_access` to receive a refresh token. Use the same token endpoint with the RFC 7009 revocation form to revoke an access token or revoke a grant using its refresh token.
4. MCP verifies the access token for the canonical resource, checks its expiry and scopes, then signs each internal request with ECDSA P-256/SHA-256. A public issuer accepts the token only when the request origin and path are exactly that resource. A loopback issuer also accepts `/mcp` when local Wrangler rewrites the request onto its internal address. The claims bind issuer, Gateway audience, principal ID, key ID, method, provider path, operation body digest and expiration. The internal credential expires within 30 seconds and the remaining MCP deadline. Gateway verifies it using a local public key ring. Every execution reloads the current principal policy and passes through the existing provider authorization, rate limiting, quota reservation and secret resolution. Keep HTTP access logs and tracing configured to exclude authorization headers, bodies and OAuth query strings. A stolen delegation can be replayed for the same request during its brief lifetime. TLS or a Service Binding protects that hop.

## Modes and storage

| Operator setting | Legacy Gateway bearer | OAuth access token | Gateway transport |
| --- | --- | --- | --- |
| `bearer` or absent | Accepted | Rejected | Service Binding or HTTPS |
| `oauth` | Rejected at MCP | Accepted | Service Binding or HTTPS |
| `hybrid` | Exact configured digest and Gateway validation | Accepted | Service Binding or HTTPS |

The principal token remains usable as browser proof of entitlement in OAuth-only mode. Local stdio and CLI use their existing credentials. Hybrid dispatch checks the operator’s legacy digest list once. An OAuth validation failure ends the request.

| Binding or variable | Owner and purpose |
| --- | --- |
| `OAUTH_KV` | MCP environment-specific KV for provider registrations, encrypted grant properties, codes and token records |
| `OAUTH_STATE` | MCP SQLite Durable Object class `OAuthState`, one coordinator per environment, migration `oauth-v1` |
| `MCP_OAUTH_ISSUER` | Canonical HTTPS origin with no trailing slash, identical to `GATEWAY_DELEGATION_ISSUER` |
| `MCP_DELEGATION_AUDIENCE` | Environment-specific Gateway identifier, identical to `GATEWAY_DELEGATION_AUDIENCE` |
| `MCP_DELEGATION_PRIVATE_JWK`, `MCP_DELEGATION_KID` | Worker secret holding a private P-256 JWK and a variable identifying its verifier key |
| `GATEWAY_DELEGATION_KEYS` | JSON object mapping accepted key IDs to public P-256 JWKs |
| `MCP_LEGACY_TOKEN_DIGESTS` | Hybrid-only comma-separated lowercase SHA-256 digests of permitted legacy tokens |
| `MCP_OAUTH_ACCESS_TTL`, `MCP_OAUTH_REFRESH_TTL` | Seconds, default 900 and 2,592,000 respectively. Minimum 60, maxima 3,600 and 2,592,000 |
| Existing MCP and Gateway rate-limit bindings | Pre-authentication IP limits, principal limits and operation limits remain required |

KV replication may briefly delay recognition of a new client or grant. The DO checks a positive allowlist of hashed credentials, serializes exchanges, records code consumption, and fences revocation before responding. Expired ledger entries are ineligible even before alarm cleanup. Registrations have a renewable 90-day TTL and a global admission limit of 100 attempts per UTC day. Losing an exchange response can require new browser consent because Poros enforces single-use refresh even during the provider’s previous-token retry window. State or key loss requires reauthorization. Disabling a principal blocks new Gateway execution even if the Agent still holds tokens.

The single coordinator limits throughput and is an availability dependency. Monitor authorization latency, storage growth, 429s and 503s. Separate development and production KV, DO instances, signing keys, issuers and audiences. Store provider API keys only in the Gateway’s existing credential bindings.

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

Approve and Deny now return `200` HTML from the canonical origin. A per-response nonce allows one inline script to call `location.replace` with the exact registered redirect URI. A same-tab link is the fallback. That navigation is a new document load, so `form-action` does not follow the client’s later redirects. The consent form allows `form-action 'self'` only. The completion document uses `form-action 'none'`, `script-src` with that nonce, `Cache-Control: no-store`, and `Referrer-Policy: no-referrer`. The Gateway credential remains in the same-origin POST body. It is not copied into the callback URL, the HTML, or logs. The worker checks that the callback is the stored registered URI plus OAuth response parameters (`code`, `state`, `iss`, `error`, `error_description`, `error_uri`) before writing the page.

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
