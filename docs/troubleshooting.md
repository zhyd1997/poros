# Troubleshooting

Use this page when a self-hosted Gateway or remote MCP deployment fails. Diagnostic commands print status and error codes. They do not print secret values. Do not disable authentication, and do not put `*` or `null` into `MCP_ALLOWED_ORIGINS`, to make a client connect.

Placeholder hosts below stand for your own origins.

## ORIGIN_NOT_ALLOWED

**Symptoms.** HTTP 403 with `"code": "ORIGIN_NOT_ALLOWED"`. A browser consent form returns that code after Approve. Non-browser MCP clients that omit `Origin` do not hit this check.

**Possible causes.**

- The browser sent `Origin: null`. Chrome does that for a native form POST when the consent page uses `Referrer-Policy: no-referrer`. Current consent HTML uses `same-origin` so the POST carries the real issuer origin. An older MCP Worker build still has the failing policy.
- The request `Origin` is not in `MCP_ALLOWED_ORIGINS`.
- The consent POST origin is not exactly `MCP_OAUTH_ISSUER`. Consent allows that exact issuer origin even when the allowlist is empty. Any other origin is rejected.

**Checks.**

```sh
# Response code only. Do not log the consent form body.
curl -sS -D - -o /dev/null \
  -H "Origin: https://mcp.example.com" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -X POST "https://mcp.example.com/authorize" \
  --data "decision=approve"
```

Compare the deployed MCP Worker version with the build that sets consent `Referrer-Policy: same-origin`. Confirm `MCP_OAUTH_ISSUER` is the public origin users type in the browser, with no trailing slash, under `env.production.vars`.

**Resolution.** Deploy the current MCP Worker. Set `MCP_ALLOWED_ORIGINS` to the exact `https` origins of browser clients that send `Origin`. Leave it empty only when clients omit `Origin`. Keep consent validation strict.

**Security.** Accepting a null or wildcard origin would disable CSRF protection on consent and on MCP requests. Do not do that in production.

## form-action callback chain

**Symptoms.** The browser stays on the consent page. The console says sending form data to `https://<issuer>/authorize` violates `form-action 'self' <callback-origin>`. The worker log can still show `POST /authorize` returning `303`. The client never calls `/oauth/token`.

**Possible causes.** Chrome applies `form-action` to every hop of a redirect that begins as a form POST, and the message cites the original action URL. An older consent page allows `'self'` and the registered callback origin, then answers Approve or Deny with `303`. A callback that redirects to a second origin is cancelled. Direct callbacks such as ChatGPT have no second hop, so they can succeed on that older build.

**Checks.** In DevTools, confirm the blocked directive is `form-action` and that the POST response is a redirect. The completion-page build returns `200` HTML from `/authorize` with `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and `script-src 'nonce-…'`.

**Resolution.** Deploy the MCP Worker build that returns the same-origin completion page. Start consent again. In-flight pages from the previous build can still receive a `303`. Detail: [CSP form-action and callback chains](oauth.md#troubleshooting-csp-form-action-and-callback-chains).

**Security.** Do not remove `form-action`, and do not allow every HTTPS origin. The completion page navigates only to the exact registered redirect URI. The Gateway credential stays in the same-origin POST body.

## OAuth KV binding missing

**Symptoms.** With `MCP_AUTH_MODE=oauth` or `hybrid`, the Worker returns HTTP 500 `INTERNAL_ERROR` and logs `mcp.config.invalid`. Startup validation throws `Missing OAuth bindings` when `OAUTH_KV`, `OAUTH_STATE`, the delegation secret, `MCP_DELEGATION_KID`, or `MCP_DELEGATION_AUDIENCE` is absent. Bearer mode does not require `OAUTH_KV`.

**Possible causes.** The binding exists only in the top-level Wrangler config. Named environments do not inherit `kv_namespaces` or `durable_objects`. The production block in the repository sets `"migrations": []` and omits `OAUTH_KV` on purpose until OAuth is provisioned.

**Checks.**

```sh
pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production
pnpm --filter @workspace/mcp-worker exec wrangler kv namespace list
```

If production uses an operator override, add the same `--config` used for deploy. See [deployment](deployment.md#b-routine-redeployment-after-source-updates).

The dry run should list `OAUTH_KV` and `OAUTH_STATE` before you set `MCP_AUTH_MODE` to `oauth` or `hybrid`. A warning that those top-level bindings are not inherited is expected before that step. `kv namespace list` is the account inventory, not a per-environment binding list. Match an id from that inventory to the `env.production` binding. Do not use `local-oauth`.

**Resolution.** Create a namespace and add the binding, the Durable Object, and migration tag `oauth-v1` under `env.production`. Follow [Manual rollout](oauth.md#manual-rollout). Use a real namespace id from your account, not `local-oauth`.

**Security.** Do not point production at a development namespace. Registrations and encrypted grants in that namespace are environment credentials.

## Incorrect issuer or audience

**Symptoms.** OAuth discovery shows a different origin from the URL the client configured. Delegation calls fail with HTTP 401 even though the browser consent succeeded. Public resource checks reject a token presented on another host.

**Possible causes.**

- `MCP_OAUTH_ISSUER` is missing from `env.production.vars`, so a later edit accidentally copied the local placeholder `https://poros.example`.
- `MCP_OAUTH_ISSUER` and `GATEWAY_DELEGATION_ISSUER` differ.
- `MCP_DELEGATION_AUDIENCE` and `GATEWAY_DELEGATION_AUDIENCE` differ.
- The issuer has a path or a trailing slash. The implementation requires the value to be exactly an origin.
- A public issuer accepts an access token only when `request.url` origin plus path equals `<issuer>/mcp`.

**Checks.** Fetch discovery and compare it with both Worker variable sets. Do not print signing keys.

```sh
curl -sS "https://mcp.example.com/.well-known/oauth-protected-resource/mcp"
curl -sS "https://mcp.example.com/.well-known/oauth-authorization-server"
```

`resource` must be the MCP URL. `authorization_servers` and `issuer` must be the MCP origin. Gateway `GET /health` should report `contractVersion` `1.2.0` before OAuth tool calls.

**Resolution.** Set the four paired values in the environment that actually deploys. See [Where the paired OAuth settings live](configuration.md#where-the-paired-oauth-settings-live). Redeploy the Gateway before the MCP Worker when the issuer or audience changes.

**Security.** Issuer and audience come from Worker configuration, not from `Host` or `X-Forwarded-Host`. Do not add a fallback that trusts the inbound host header.

## Invalid Poros Access Token

**Symptoms.** Consent returns an HTML error page titled “Access token rejected” (or “Authorization denied”) when the browser prefers `text/html` and the authenticator reports an authentication or authorization failure, or HTTP 401/403 JSON `access_denied` for non-HTML clients. Temporary Gateway outages and timeouts use different HTML titles and tell the user to retry with the same token. Bearer MCP returns HTTP 401 `AUTHENTICATION_FAILED`. Gateway logs `gateway.auth.failed` or `gateway.auth.misconfigured`.

**Possible causes.**

- The value typed into **Poros Access Token** is not the Gateway principal token generated for `GATEWAY_PRINCIPALS_JSON`. An OAuth access token is not that credential.
- The token fails the syntax check: printable ASCII, length 8–512, no spaces.
- `tokenSha256` in the policy does not match SHA-256 of the token, or the principal is disabled, expired, or revoked.
- `GATEWAY_PRINCIPALS_JSON` is invalid, missing, or uploaded to the MCP Worker instead of the Gateway.
- Hybrid mode rejects a legacy token whose digest is not in `MCP_LEGACY_TOKEN_DIGESTS`, even when the Gateway would accept it.
- The authorization handle was already consumed during the failed attempt. Submitting the same consent page again will not recover it.

**Checks.**

```sh
pnpm --filter @workspace/gateway token:generate
pnpm --filter @workspace/gateway exec wrangler secret list --env production
```

`secret list` shows names, not values. Confirm `GATEWAY_PRINCIPALS_JSON` is on the Gateway. Generate a replacement token rather than trying to recover a lost one from the digest.

**Resolution.** Put a new digest into the Gateway secret, deliver the raw token only to the person who approves consent, and redeploy or update the secret. For hybrid, add the same token’s digest to `MCP_LEGACY_TOKEN_DIGESTS` on the MCP Worker if that token must also be sent as `Authorization: Bearer` to `/mcp`. Restart the connection from the requesting application so a fresh `/authorize` handle is issued.

**Security.** The consent form is the only place a raw principal token should be typed during OAuth. Do not put it in chat, MCP tool arguments, or git.

## Consumed or expired authorization session

**Symptoms.** Consent POST returns HTML “Authorization session already used” / “Authorization request invalid”, or JSON `invalid_request`.

**Possible causes.** The one-time consent handle was already used (including by a prior failed Approve), the browser session cookie is missing, or the authorization request expired.

**Resolution.** Do not resubmit the same page. Start a new connection from the requesting application.

**Security.** Handles are single-use by design so a captured form cannot be replayed.

## Delegation signing or verification failures

**Symptoms.** Consent works, then `POST /mcp` returns 401 or 503. Gateway logs `gateway.auth.failed` or `gateway.auth.delegation_mismatch`. OAuth mode returns HTTP 409 `PROTOCOL_INCOMPATIBLE` when Gateway `/health` is older than contract `1.2.0`.

**Possible causes.**

- `MCP_DELEGATION_PRIVATE_JWK` is not a P-256 JWK, or `MCP_DELEGATION_KID` does not match a public key in `GATEWAY_DELEGATION_KEYS`.
- The public ring contains a private `d` parameter. Verification rejects that entry.
- Issuer, audience, HTTP method, path, or raw request body hash does not match the signed claims.
- The delegation expired, or clock skew between the MCP Worker and Gateway pushed `exp` beyond the Gateway’s 30-second verification ceiling (MCP mints delegations at 25 seconds by default to tolerate up to 5 seconds of forward clock skew).
- The OAuth path calls `GET /v1/capabilities` or `POST /v1/providers/<id>/execute` only. Other paths fail verification.
- Check MCP Worker structured logs for `mcp.oauth.delegation_rejected` (Gateway delegation 401), `mcp.oauth.unauthorized` (with `oauthReason` for access-token 401), `mcp.oauth.storage_unavailable` / `mcp.oauth.unavailable` (DO/KV 503), `mcp.oauth.refresh_replay_revoked`, `mcp.oauth.refresh_concurrent_conflict`, `mcp.oauth.token.*`, `mcp.oauth.error`, `mcp.oauth.rate_limited`, and `mcp.oauth.insufficient_scope`.

**Checks.** Confirm Gateway health reports contract `1.2.0`. Confirm the key id in MCP vars exists in the public ring. Offline coverage of a signed delegation is `pnpm --filter @workspace/mcp-worker test:e2e`. That command uses local Workers and the mock provider. It does not call production.

**Resolution.** Install the public key on the Gateway, deploy the Gateway, then upload the private JWK and key id on the MCP Worker together. Rotation order is in [Rotation and rollback](oauth.md#rotation-and-rollback).

**Security.** A private JWK on the Gateway, or a public ring that includes `d`, collapses the trust boundary. Treat a leaked private key as Gateway impersonation for every enabled principal and remove that verifier immediately.

## Wrangler environment variable inheritance warnings

**Symptoms.** `wrangler deploy --dry-run --env production` warns that `OAUTH_KV`, `OAUTH_STATE`, or `MCP_OAUTH_ISSUER` is not inherited.

**Possible causes.** Those keys are top-level in `apps/mcp-worker/wrangler.jsonc` for local OAuth development. The production environment block does not inherit `vars`, KV namespaces, or Durable Object bindings.

**Checks.** Read `env.production` in the config you actually deploy. Top-level `MCP_OAUTH_ISSUER` of `https://poros.example` must not be the production issuer.

**Resolution.** While Bearer mode remains the production setting, leave the warning in place. When enabling OAuth, add the real bindings and variables under `env.production` as described in [configuration](configuration.md). Do not delete the warning by copying the local issuer.

**Security.** Inheriting the placeholder issuer into production would mint tokens for an origin you do not control.

## Secrets Store binding failures

**Symptoms.** Authenticated search returns HTTP 503 `PROVIDER_UNAVAILABLE`. Gateway logs a credential resolution failure. Health and capabilities can still succeed because they do not read provider secrets.

**Possible causes.**

- `store_id` is still `00000000000000000000000000000000` or another placeholder.
- The secret name in the store does not match `POROS_<PROVIDER>_API_KEY`.
- The binding name does not match `SECRET_<PROVIDER>_API_KEY` in `apps/gateway/src/credentials/resolver.ts`.
- The secret was created without the Workers scope, or the production environment block omits `secrets_store_secrets`.

**Checks.** Compare the production Wrangler block with [the field table](configuration.md#field-reference). `greenhouse` and `mock` have no API-key binding. `mock` stays disabled in production even if the flag is set.

**Resolution.** Create the secret in the account Secrets Store and set the real `store_id` in the operator config. Redeploy the Gateway. New requests read the secret immediately. There is no cross-request cache.

**Security.** Keep store ids and secret values out of git when they identify a private account. The repository templates use placeholders for that reason.

## Service Binding configuration errors

**Symptoms.** HTTP 503 `GATEWAY_UNAVAILABLE` with `failureKind` `service_binding_missing` or `service_binding_invalid`. `initialize` fails even though Gateway `/health` is healthy on its public URL.

**Possible causes.**

- `MCP_GATEWAY_TRANSPORT=service-binding` but `env.production.services` has no `GATEWAY` binding.
- The target service name is not the deployed Gateway name (`poros-gateway-production` in the template).
- The Gateway was not deployed yet, or it is in another account. Service Bindings do not cross accounts.
- The binding exists but does not expose `fetch`.

**Checks.**

```sh
pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production
```

If production uses an operator override, add the same `--config` used for deploy. Confirm the dry run shows service binding `GATEWAY`. A public Gateway URL can be healthy while the binding is still wrong. MCP will not fall back to that URL when transport is `service-binding`.

**Resolution.** Deploy the Gateway first. Set the service binding and `MCP_GATEWAY_TRANSPORT` together. To use HTTPS instead, set `MCP_GATEWAY_TRANSPORT=http`, set `MCP_GATEWAY_URL` to the Gateway HTTPS origin, and keep `global_fetch_strictly_public`. See [remote MCP deployment](agents/remote-mcp.md).

**Security.** A Service Binding is a transport. It does not skip principal checks, quotas, or secret isolation.

## OAuth smoke test assertion failures

**Symptoms.** `pnpm --filter @workspace/mcp-worker smoke:oauth` exits non-zero before printing `PASS`.

**Possible causes.** The script asserts all of the following, in order:

1. `POROS_MCP_URL` is HTTPS and the URL with query and hash removed is exactly `<origin>/mcp`.
2. `POST` that URL with no token returns HTTP 401.
3. `WWW-Authenticate` contains `resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"` and `scope="poros:read poros:search offline_access"`.
4. That document’s `resource` is the MCP URL, `authorization_servers` is `[origin]`, and `scopes_supported` is `["poros:read","poros:search"]`.
5. Authorization-server metadata `issuer` is the origin, `code_challenge_methods_supported` is `["S256"]`, `registration_endpoint` is `<origin>/oauth/register`, and `scopes_supported` includes `poros:read`, `poros:search`, and `offline_access`.

If `POROS_OAUTH_ACCESS_TOKEN` is set, the script also connects with the official MCP client, requires a `poros_search` tool, and calls `poros_get_capabilities` and `poros_list_providers`. It does not run `poros_search`.

**Checks.** Run discovery with `curl` as in the issuer section. A 404 on the well-known paths means `MCP_AUTH_MODE` is `bearer` or unset. Those routes are not registered in Bearer mode.

**Resolution.** Enable `oauth` or `hybrid`, set `POROS_MCP_URL` to the canonical resource, and rerun. Supply an access token only when you want the authenticated half. A failing assertion after a 401 usually means the issuer origin and the public URL differ.

**Security.** The access token in the environment is a credential. Do not commit shell history or CI logs that expand it.

## OAuth connection diagnostics

Use the Worker’s sanitized event fields, status and request ID. Compare a single controlled session over time. Each HTTP request has its own ID. Do not collect raw URLs, Authorization headers, cookies, form bodies, token responses or secrets.

| Event and status                            | Diagnostic                                                        | Interpretation and action                                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp.oauth.unauthorized` 401                | `oauthReason=token_missing`                                       | Expected on initial discovery. Repeated missing credentials after consent warrant checking client storage and header forwarding.               |
| `mcp.oauth.unauthorized` 401                | `token_invalid_or_expired`                                        | Active ledger entry but provider validation failed. Refresh if eligible. Check issuer, KV availability and expiry if persistent.               |
| `mcp.oauth.unauthorized` 401                | `token_expired`                                                   | Worker expiry check failed. Refresh using the current credential.                                                                              |
| `mcp.oauth.unauthorized` 401                | `token_inactive_or_revoked`                                       | No active ledger entry. This includes expired, unknown and revoked tokens. Try an eligible refresh, then reconnect if the grant is inactive.   |
| `mcp.oauth.error` 400                       | `refresh_token_not_active`                                        | Unknown, expired or revoked refresh token. Stop retries and reconnect.                                                                         |
| `mcp.oauth.refresh_replay_revoked` 400      | `refresh_token_replayed`                                          | Reuse after rotation revoked the family. Investigate possible exposure or stale storage and obtain new consent.                                |
| `mcp.oauth.refresh_concurrent_conflict` 400 | `refresh_token_concurrent_conflict`                               | Overlapping refresh lost the race. Use the winner’s saved credentials and serialize refresh. Never retry the spent token.                      |
| `mcp.oauth.insufficient_scope` 403          | `error="insufficient_scope"` in challenge, `missingScope` in logs | Approve the required resource permissions, preserving prior scopes. Offline access cannot authorize search.                                    |
| `mcp.oauth.token.issued` 200                | `refreshTokenIssued=false`                                        | With `offlineAccessGranted=false`, the code exchange yielded an access token alone. Reconnect once with a client that requests offline access. |
| `mcp.oauth.token.refreshed` 200             | `oauthGrantType=refresh_token`                                    | Check `refreshTokenIssued=true` and subsequent authenticated calls. Persist the rotated credentials together.                                  |

`accessTokenExpiresIn` is the response lifetime in seconds. `offlineAccessGranted` reflects the effective scope returned for that exchange, which may be narrower than the original grant. `refreshTokenIssued` reports whether the provider actually returned a refresh token. Missing fields on older versions or errors are unknown. See the [live checklist](oauth.md#verify-an-existing-oauth-deployment).

## HTTP 401, 403, and 503

| Status | Code you should see              | Typical meaning                                                                                                                                                                                             |
| ------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401    | `AUTHENTICATION_FAILED`          | Missing, malformed, expired, revoked, or unknown credential. OAuth adds `WWW-Authenticate` with `resource_metadata` and may set `error=invalid_token`                                                       |
| 401    | Gateway `Authentication failed.` | Bearer digest mismatch, or delegation signature, issuer, audience, expiry, method, or path check failed                                                                                                     |
| 403    | `ORIGIN_NOT_ALLOWED`             | `Origin` present and not allowlisted, and not the exact consent issuer                                                                                                                                      |
| 403    | `AUTHORIZATION_FAILED`           | OAuth token lacks `poros:read`, or a later call lacks `poros:search`. `WWW-Authenticate` may set `insufficient_scope`. Worker logs use `mcp.oauth.insufficient_scope` with `requiredScope` / `missingScope` |
| 403    | `access_denied`                  | Consent credential rejected, or the token shape is outside the 8–512 printable-ASCII rule                                                                                                                   |
| 403    | Gateway authorization error      | Principal is authenticated but the provider or operation is not allowed                                                                                                                                     |
| 503    | `GATEWAY_UNAVAILABLE`            | MCP could not reach the Gateway, or the Service Binding is missing or invalid                                                                                                                               |
| 503    | `PROVIDER_UNAVAILABLE`           | Gateway rate-limit binding threw, a secret is missing, or the provider cannot run                                                                                                                           |
| 503    | `temporarily_unavailable`        | OAuth storage or an unexpected authorization error. Retry later. A 429 `temporarily_unavailable` means the registration or route rate limit fired                                                           |
| 409    | `PROTOCOL_INCOMPATIBLE`          | OAuth delegation requires Gateway contract `1.2.0`                                                                                                                                                          |
| 500    | `INTERNAL_ERROR`                 | Invalid MCP config, or Gateway principal JSON failed to parse. Missing rate-limit bindings on the Gateway also fail closed with 500                                                                         |

Bearer MCP clients that omit a token get `WWW-Authenticate: Bearer realm="poros-mcp"`. OAuth and hybrid clients get the resource-metadata challenge instead, unless hybrid accepts the legacy digest first.

## MCP connects, then a tool call fails

**Symptoms.** `initialize` and `tools/list` succeed. `poros_search` returns an error, or the client shows a tool error after a successful connection.

**Possible causes.**

- The access token has `poros:read` and not `poros:search`. Discovery only needs read. Search needs the search scope and Gateway `allowedOperations` containing `search`. After v0.4.2, reconnect clients that discovered only `poros:read` so they pick up the updated challenge and protected-resource metadata.
- The principal allowlist omits the requested provider, or `allowedProfiles` omits the named profile.
- Daily quota or an edge rate limit returned 429.
- The provider secret or upstream call failed. The MCP response should preserve a sanitized provider error and may still return partial results from other providers.
- Gateway contract is older than `1.2.0` on the OAuth path (HTTP 409 during authentication, so later tools never run).
- `poros_validate_request` was skipped and the request exceeds hosted bounds (`maxProviders` 8, `maxRequestBudget` 5, and the other hosted ceilings).

**Checks.** Call `poros_get_capabilities`, then `poros_list_providers`, then `poros_validate_request` before `poros_search`. Capabilities report profiles, bounds, and authentication metadata. They do not return `principalId`. In Gateway mode, `poros_list_providers` returns `principalId`, provider authorization, and `allowedProfiles`. `pnpm smoke:mcp-production` is the Bearer smoke: health, unauthenticated rejection, initialize, tool list, provider list, and request validation with zero paid searches. It does not apply to an OAuth-only MCP deployment; use `smoke:oauth` there. See [deployment verification](deployment.md#g-post-deployment-verification).

**Resolution.** Approve `poros:search` at consent, or issue a Bearer principal whose policy allows `search`. Add the provider to `allowedProviders`. Raise quota only as an operator policy change. Fix upstream credentials in Secrets Store rather than in the client.

**Security.** A client that can initialize cannot be given search by weakening scope checks. Add the scope on a new consent or a new principal.

## Upstream provider rate limits and timeouts

**Symptoms.** Search status is `partial`. A provider `stopReason` is `timeout`, or the error code is `UPSTREAM_RATE_LIMITED` or `UPSTREAM_CREDIT_EXHAUSTED`. HTTP 429 from Poros itself is `RATE_LIMIT_EXCEEDED` or `QUOTA_EXCEEDED` and is not an upstream vendor limit. HTTP 504 `REQUEST_TIMEOUT` means the MCP deadline (`MCP_REQUEST_DEADLINE_MS`, default 30000) expired.

**Possible causes.**

- Vendor 429 or credit exhaustion.
- `serpapi` needs a longer ceiling. The checked-in override is 20000 ms, still under the 25000 ms contract ceiling, and still inside the MCP deadline.
- Retries are skipped when the remaining deadline cannot fit another attempt.
- Service Binding traffic shares the Gateway `unknown-caller` pre-auth bucket. A high fan-out can trip `RL_PREAUTH` (300 per 60 seconds per location) even for valid principals. Per-principal limits still apply on top.

**Checks.** Read `metadata.providers`, `errors`, and `metadata.status` in the tool result. Correlate `gatewayRequestId` with Gateway logs. Logs must not contain the authorization header or the query.

**Resolution.** Narrow providers, lower `requestBudget`, or wait for the vendor limit. Adjust `GATEWAY_PROVIDER_TIMEOUTS_JSON` inside the contract ceiling if one provider is slow. Do not raise the MCP deadline above 60000. The configuration loader rejects that.

**Security.** Do not route around a 402 or 429 by putting a provider API key in the MCP client. Quota and vendor limits are enforced in the Gateway.

## What still works when OAuth is off

Bearer authentication, local stdio, and the CLI do not use `OAUTH_KV`. A production MCP Worker with `MCP_AUTH_MODE` unset keeps accepting `Authorization: Bearer <principal token>`. OAuth discovery routes return 404 until the mode changes. That is the rollback target described in [oauth.md](oauth.md#rotation-and-rollback).
