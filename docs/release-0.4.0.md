# Poros v0.4.0 release report

Working tree based on `e4fe517` (`v0.3.4`), including OAuth (`892bfce`) and the consent Origin fix (`30c64f2`). Application version `0.4.0`. Gateway contract `1.2.0`. Categorized notes and migration steps are in [CHANGELOG.md](../CHANGELOG.md).

The original implementation report did not deploy production. The operator later reported, on 2026-12-11, that production OAuth was deployed and that ChatGPT connected and ran a real search. This file records that report. Documentation review did not deploy, did not tag, and did not repeat the search. There is no git tag for `0.4.0` in this repository.

Operator procedures live in [OAuth and operations](oauth.md). Quality numbers live in [Offline performance benchmarks](benchmarks.md).

## Architecture decision

OAuth stays inside `apps/mcp-worker`. `@cloudflare/workers-oauth-provider@1.4.2` handles registration, consent transactions, code exchange, token encryption, and refresh. Poros keeps the existing Hono app and stateless MCP handler.

The library's KV records are not the authority for single-use codes or revocation. One SQLite Durable Object, `OAuthState`, serializes exchange and revocation. After consent, the browser's Gateway credential is checked with a read-only capabilities call and then discarded. Search still runs only after the Gateway reloads the principal and applies its allowlist, rate limit, quota, and secret resolution.

Custom Service Binding RPC was rejected because this runtime does not carry `AbortSignal` across that RPC. Each Gateway call instead uses the existing fetch transport and a short-lived `Poros-Delegation` credential (ECDSA P-256 / SHA-256). Bearer callers keep their current credential and transport.

## Implementation summary

Shipped in this working tree:

- `MCP_AUTH_MODE` of `bearer` (default), `oauth`, or `hybrid`. Missing OAuth configuration fails closed. A failed OAuth check does not fall through to another mechanism.
- Protected-resource metadata, authorization-server metadata, S256 PKCE, authorization code, refresh, and RFC 7009 revocation.
- Dynamic client registration for public clients, with exact HTTPS redirect URIs. Registration creates no principal and no quota.
- Browser consent bound to an existing Gateway principal. Scopes are `poros:read`, `poros:search`, and `offline_access`.
- Signed per-request Gateway delegation and contract `1.2.0`. `allowedProfiles` is returned only when the client sends `Poros-Capability-Features: profiles`.
- Named profiles `quick`, `standard`, and `deep` in Core, the CLI, MCP validation, and Gateway capabilities. Omitting `profile` keeps the previous defaults.
- A versioned synthetic quality corpus on `pnpm bench:offline`.

Reused: `McpRequestAuthenticator`, Gateway principal policy, quota reservation, rate limits, Service Binding and HTTPS transports, and the stateless MCP handler.

Intentionally deferred: Client ID Metadata Documents, OIDC claims, a separate authorization Worker, public plugin distribution, and automated production deployment.

## Authentication compatibility

| Mode | Legacy Gateway bearer | OAuth access token | Gateway transport |
| --- | --- | --- | --- |
| `bearer` or unset | Accepted | Rejected | Service Binding or HTTPS |
| `oauth` | Rejected at MCP | Accepted | Service Binding or HTTPS |
| `hybrid` | Exact configured digest, then Gateway validation | Accepted | Service Binding or HTTPS |

Local stdio and the CLI keep their existing credentials. The principal token remains valid as browser proof of entitlement when MCP itself is OAuth-only. Hybrid classification uses the operator's digest list once per request.

## Security review

Trust boundary: external clients see the MCP Worker. Upstream provider credentials stay in the Gateway. OAuth access tokens are not forwarded. The Gateway sees either the legacy bearer token or a delegation whose claims bind issuer, audience, principal, key id, method, path, body digest, scope, and expiry. Delegation lifetime is at most 30 seconds and the remaining MCP deadline. The same request can be replayed during that window. TLS or a Service Binding protects the hop.

Consent stores an opaque subject and the verified principal id. A shared principal is shared entitlement, not a per-user identity. Disabling the principal blocks new Gateway execution even if the agent still holds tokens.

Revocation is fenced in the Durable Object before the response is returned. Authorization codes last five minutes and are single-use. Refresh tokens are single-use even inside the provider's previous-token retry window, so a lost token response can require new consent. Registration is capped at 100 attempts per UTC day. The coordinator is a single object per environment, so it is both the consistency point and an availability limit.

Public issuers accept an access token only for the exact canonical origin and `/mcp` path. Loopback issuers also accept `/mcp` when Wrangler rewrites `request.url` to its internal address. Issuer and resource values come from operator configuration, not from forwarded host headers.

Unresolved risks, all accepted for this release:

- Dynamic client registration remains available because ChatGPT documents it. The MCP authorization specification dated 2026-07-28 deprecates it for new implementations. CIMD-only hosts are not covered.
- KV replication can delay visibility of a new client or grant. The Durable Object allowlist is what authorizes use.
- A stolen delegation is reusable for the identical request until it expires.
- The public tree does not contain production KV ids or signing keys. The operator reported a live ChatGPT OAuth search on 2026-12-11. This report does not re-verify vendor credentials or that deployment's bindings.

## Cloudflare resources

New MCP bindings and variables, created per environment when OAuth is enabled:

| Name | Kind |
| --- | --- |
| `OAUTH_KV` | KV for provider registrations, encrypted grants, codes, and token records |
| `OAUTH_STATE` | SQLite Durable Object class `OAuthState`, migration tag `oauth-v1` |
| `MCP_OAUTH_ISSUER` | Canonical origin, no trailing slash |
| `MCP_DELEGATION_AUDIENCE` | Gateway audience, matched by `GATEWAY_DELEGATION_AUDIENCE` |
| `MCP_DELEGATION_PRIVATE_JWK` | Secret. Private P-256 JWK |
| `MCP_DELEGATION_KID` | Variable naming the verifier key |
| `MCP_LEGACY_TOKEN_DIGESTS` | Hybrid only. Comma-separated SHA-256 digests |
| `MCP_OAUTH_ACCESS_TTL` | Optional seconds. Default 900, maximum 3600 |
| `MCP_OAUTH_REFRESH_TTL` | Optional seconds. Default and maximum 2592000 |

Gateway additions: `GATEWAY_DELEGATION_KEYS` (secret, public JWK ring), `GATEWAY_DELEGATION_ISSUER`, and `GATEWAY_DELEGATION_AUDIENCE`.

Checked-in production MCP config omits the OAuth KV namespace, Durable Object, and issuer. `wrangler deploy --dry-run --env production` warns that those top-level fields are not inherited. The warning is expected while Bearer mode stays on. Do not copy the local placeholder issuer into production. Add the real bindings in [rollout step 3](oauth.md#manual-rollout).

## Test report

Host: Node v24.22.2, pnpm 12.26.0. Date: 2026-12-11. No paid upstream calls. No tests were skipped in the Node reporters below.

| Command | Result |
| --- | --- |
| `pnpm typecheck` | 20 / 20 tasks passed. This run preceded the loopback resource-match change. |
| `pnpm --filter @workspace/mcp-worker typecheck` | Passed after that change. |
| `pnpm lint` | 12 / 12 tasks passed before the same change. |
| `pnpm --filter @workspace/mcp-worker lint` | 0 warnings after that change. |
| `pnpm test` | 19 / 19 tasks passed, including Gateway 21 tests and, in that run, MCP Worker 15 tests. |
| `pnpm --filter @workspace/mcp-worker test` | 5 files, 16 tests passed after the resource-match change. |
| `pnpm --filter @workspace/mcp-worker test:e2e` | Passed. Portable HTTP, legacy Service Binding, and signed OAuth delegation all reached the local Gateway mock provider. |

`pnpm test` package counts in the full run: core 78, providers 48, llm 6, gateway-contracts 10, gateway-client 11, agent-runtime 21, gateway 21, stdio MCP 8, CLI 14. Failures: 0.

The e2e script prints the expected production-binding warning, then:

`PASS: CLI Direct == CLI Gateway == Stdio MCP == Remote MCP (HTTP & Service Binding) -> Local Gateway Worker (Auth, Authz, DO Quota, Smoke Script, Mock Fixture) parity verified.`

Offline OAuth coverage includes discovery, unsafe registration, denial, cross-origin consent rejection, null-origin consent rejection, consent `Referrer-Policy: same-origin`, PKCE mismatch, parallel code redemption, initialization, an incompatible Gateway contract (`409`), refresh rotation, scope failure (`403`), and revocation. A public token presented to a different origin is rejected. Loopback issuers accept `/mcp` on another host so the Wrangler proxy can call the worker. Real Chrome consent Approve/Deny coverage lives in `pnpm --filter @workspace/mcp-worker test:oauth-browser` and the MCP Worker e2e path.

`/private` signed-out redirect and signed-in fixture view were recorded in the implementation session. This completion pass did not repeat that check. `apps/web` authentication code was not modified.

`pnpm bench:offline` was not re-run in this pass. The corpus metrics below are the recorded baseline already stored in `docs/benchmarks.md`.

## Benchmark report

Dataset SHA-256 `f2496d3a9145842cab39a183adf29fdfb08ca00ea85f4bf0994955036fd40eb3`. Node v24.22.2, 30 iterations, synthetic providers only. Definitions and the v0.3.4 timing baseline are in [benchmarks.md](benchmarks.md).

| Profile | Provider cap / request cap | Precision / recall | nDCG | Freshness / availability | Duplicate P / R | Coverage | Bytes / est. tokens | Requests / cost units | p50 / p95 ms |
| --- | --- | --- | ---: | --- | --- | --- | ---: | --- | ---: |
| quick | 1 / 1 | .50 / .33 | .745 | 1 / 1 | — / — | 1/3 | 1,750 / 438 | 1 / 1 | 6.72 / 14.21 |
| standard | 3 / 6 | .75 / 1 | .951 | 1 / 1 | 1 / 1 | 3/3 | 3,461 / 866 | 3 / 3 | 10.75 / 22.27 |
| deep | 8 / 12 | .75 / 1 | .951 | 1 / 1 | 1 / 1 | 3/3 | 6,770 / 1,693 | 3 / 3 | 8.06 / 20.06 |

Quick had no duplicate pairs. These figures describe one synthetic query. They are not a live relevance or cost comparison.

## Agent compatibility

Offline evidence and live vendor evidence stay separate. Detail is in [the agent guide](agents/README.md).

| Host | What this release shows |
| --- | --- |
| Official MCP TypeScript SDK | Offline verification for Bearer on HTTP and Service Binding, and for OAuth over local Service Binding, including a profile search. |
| CLI | Offline Direct, Gateway, and mock coverage in the existing CLI suite. Not an OAuth MCP client. |
| ChatGPT | Operator-reported production OAuth connection and one real search on 2026-12-11. Not re-executed here. |
| ChatGPT Work | Not a separate recorded check. |
| Claude Code, Codex, Google Antigravity, Gemini | Bearer or CLI paths remain protocol-compatible where a guide exists. Gemini has no recorded Poros session. None of these OAuth flows were verified in-product. |
| Cursor, Cursor Cloud Agents, Grok | Unchanged conditional status. Production `initialize` evidence is still the v0.3.1 Bearer result. OAuth in those products is unverified. |

## Deployment and rollback

Follow [Manual rollout](oauth.md#manual-rollout) and [Rotation and rollback](oauth.md#rotation-and-rollback). Order: deploy the Gateway with the verifier key, deploy MCP in `bearer`, prove the existing zero-credit smoke, then provision OAuth storage and switch to `hybrid` only by an explicit operator edit.

Rollback starts by setting `MCP_AUTH_MODE=bearer` and confirming legacy traffic. Keep the OAuth namespace during that window. After the `oauth-v1` migration exists, prefer a forward Bearer deployment over restoring a pre-migration Worker version. Restore the previous principal JSON before restoring an older Gateway.

## Remaining issues

| Item | Class |
| --- | --- |
| Live ChatGPT OAuth and one real search | Operator-reported on 2026-12-11 after the consent Origin fix. Not re-run in documentation review. Workspace id and provider mix were not attached |
| ChatGPT Work, Cursor, Cursor Cloud, Grok end-to-end, Claude, Gemini, Codex OAuth | Unverified |
| Production KV, Durable Object, and signing keys | Required for the reported OAuth deployment. The public `wrangler.jsonc` production block still omits them on purpose. Real ids stay in operator config |
| No `v0.4.0` git tag | Version is `package.json` `0.4.0`. This documentation pass does not push a tag |
| Wrangler warning that production does not inherit local OAuth bindings | Expected until rollout step 3 |
| CIMD, OIDC, and public plugin distribution | Deferred |
| Automated production deployment | Deferred, still operator-controlled |
| Single OAuth Durable Object as a throughput and availability limit | Accepted residual risk |
| Delegation replay for the same request within 30 seconds | Accepted residual risk |
| DCR kept for ChatGPT while the current MCP spec deprecates it | Accepted compatibility choice |

No offline release blocker remains in the commands above.

## Hotfix: browser consent Origin null (v0.4.0)

### Confirmed root cause

Consent HTML previously set `Referrer-Policy: no-referrer`. A real headless Chrome form POST under that policy sends `Origin: null` and omits `Referer`. Request hygiene rejects any present Origin that is not the canonical issuer (`403 ORIGIN_NOT_ALLOWED`), and `/authorize` also requires an exact same-origin `Origin`. The Gateway principal token never reached entitlement verification.

Under `Referrer-Policy: same-origin`, Chrome sends the real consent origin on the native form POST. Cross-origin Approve/Deny redirects keep `no-referrer` so authorization parameters do not leak through `Referer`.

### Code change

- `apps/mcp-worker/src/oauth.ts`: consent HTML `Referrer-Policy` is `same-origin`; deny and approve redirects to the client remain `no-referrer`.
- Strict Origin validation is unchanged. Null and unrelated origins still fail closed.
- Bearer, OAuth, and Hybrid authentication paths are unchanged. Gateway delegation, principal policy, quotas, and Service Binding behavior are unchanged.

### Verification

Host for this hotfix pass: Node v22.24.0, pnpm 12.26.0, Google Chrome headless. Date: 2026-12-11. No production deploy. No paid upstream calls.

| Command | Result |
| --- | --- |
| `pnpm --filter @workspace/mcp-worker typecheck` | Passed |
| `pnpm --filter @workspace/mcp-worker lint` | 0 warnings |
| `pnpm --filter @workspace/mcp-worker test` | 5 files, 16 tests passed |
| `pnpm --filter @workspace/mcp-worker test:oauth-browser` | Passed (Approve/Deny same-origin Origin; null and cross-origin rejected) |
| `pnpm --filter @workspace/mcp-worker test:e2e` | Passed, including Chrome consent against the local hybrid Worker and signed OAuth search |

CI installs Chrome via `browser-actions/setup-chrome` and sets `CHROME_PATH` before the browser and e2e steps.

- Unit coverage asserts consent page policy, deny/approve redirect policy, and `ORIGIN_NOT_ALLOWED` for `Origin: null` and cross-origin consent POSTs.
- Browser coverage drives real Chrome Approve and Deny submissions and confirms a same-origin `Origin` while programmatic null/cross-origin POSTs remain rejected.

### Operator deploy

Deploy only the MCP Worker. No secret or binding changes. Do not automate production deploy from this tree.

```sh
pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
```

Then repeat ChatGPT OAuth consent with an existing Gateway principal token.

## Hotfix: CSP form-action on callback redirect chains (v0.4.0)

### Confirmed root cause

Chrome enforces `form-action` on every hop after a form POST and reports the violation against the original action. Consent HTML allowed `'self'` and the registered callback origin. `POST /authorize` succeeded and returned `303` to that callback. When the callback is a relay that redirects to another origin, Chrome cancels the chain before the client receives the code. The console says sending form data to `/authorize` violates `form-action 'self' <relay-origin>`. Direct callbacks such as the verified ChatGPT redirect have no second hop.

A headless Chrome 157 probe reproduced it: the credential POST was same-origin, the relay GET carried the code without the credential or a `Referer`, and the next origin was never requested. The same probe’s same-origin completion page reached the final hop with no CSP violation.

### Code change

- `POST /authorize` for Approve and Deny returns a same-origin completion document. `location.replace` opens the exact registered redirect URI. The consent form’s `form-action` is `'self'`. The completion document uses a nonce script, `form-action 'none'`, `Cache-Control: no-store`, and `Referrer-Policy: no-referrer`.
- Redirect targets must match the stored registered URI. The Gateway credential stays in the POST body.
- GET PKCE failures remain `303`. Bearer mode still hides the OAuth routes. Origin checks still reject null and unrelated origins.

### Verification

Host: Node v22.24.0, pnpm 12.26.0, Google Chrome 157.0.8103.50 headless. Date: 2026-12-11. No production deploy. No live Google client. No paid upstream calls.

| Command | Result |
| --- | --- |
| `pnpm --filter @workspace/mcp-worker typecheck` | Passed |
| `pnpm --filter @workspace/mcp-worker lint` | 0 warnings |
| `pnpm --filter @workspace/mcp-worker test` | 5 files, 19 tests passed |
| `pnpm --filter @workspace/mcp-worker test:oauth-browser` | Passed, including the legacy multi-hop block and the completion-page chain |
| `pnpm --filter @workspace/mcp-worker test:e2e` | Passed, including Chrome consent against the local hybrid Worker and signed OAuth search |

### Operator deploy

Deploy only the MCP Worker. No secret or binding changes. Do not automate production deploy from this tree.

```sh
pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
```

Repeat ChatGPT OAuth consent with an existing Gateway principal token. A live Google client still needs its own successful connection before that client is called compatible. [Operator notes](oauth.md)

## Suggested pull request

Title: `feat: add OAuth-authenticated MCP connections and bounded search profiles`

Summary:

- Add optional OAuth and hybrid authentication on the existing MCP Worker, with dynamic registration, PKCE consent against an existing Gateway principal, and signed per-request delegation.
- Keep Bearer as the default. Gateway authorization, quotas, and provider credentials stay authoritative.
- Add `quick`, `standard`, and `deep` execution profiles and a synthetic quality corpus.
- Bump the application to `0.4.0` and the Gateway contract to `1.2.0`.

Migration: existing Bearer installs keep working with no new bindings. OAuth stays off until the operator provisions storage and sets `MCP_AUTH_MODE`. See [oauth.md](oauth.md) and this report.

Security notes: do not log authorization headers, token bodies, or OAuth query strings. Do not place the local issuer or a real KV id in the checked-in production config. A shared principal remains shared entitlement.

Verification checklist:

- `pnpm typecheck`
- `pnpm lint`
- `pnpm test`
- `pnpm --filter @workspace/mcp-worker test:e2e`
- `pnpm bench:offline` when comparing the corpus baseline
- Production smoke only after the operator deploy, split into Bearer, discovery, and an explicitly budgeted search
