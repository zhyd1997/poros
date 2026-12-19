# Connect ChatGPT to Poros

**Verification.** On 2026-12-11 the operator reported a production connection: ChatGPT completed OAuth with Dynamic Client Registration against the remote MCP server and executed a real job search. This page records that report. The documentation revision did not repeat the search, did not capture the workspace id, and did not read production tokens.

**ChatGPT Work** uses the same server endpoints when the workspace allows a custom MCP connector. A separate Work-account session was not part of the reported check, so Work stays unverified.

Custom connections do not mean public plugin distribution or Deep Research compatibility. [OpenAI custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server) · [Authentication](https://developers.openai.com/plugins/build/auth) · [Poros operator guide](../oauth.md)

## What you need

- An MCP Worker with `MCP_AUTH_MODE=oauth` or `hybrid`, a public HTTPS URL that ends in `/mcp`, and OAuth storage provisioned. Bearer-only mode returns 404 for the OAuth discovery routes.
- A Gateway principal that is enabled, unexpired, and allowed to `search` the providers you will call. The raw token is entered only on the Poros consent page.
- Workspace permission to add a custom remote MCP server.

The principal token is not the MCP `Authorization` header in OAuth mode. ChatGPT obtains an access token from `/oauth/token` after consent. Keep a Bearer header only for clients listed under hybrid in [remote MCP](remote-mcp.md#choose-an-authentication-method).

## Connect

1. In the custom MCP connection UI, enter the canonical HTTPS URL ending in `/mcp`.
2. Select OAuth. Leave Dynamic Client Registration enabled. Poros exposes `POST /oauth/register`. The client must register the exact HTTPS redirect URI the host will use. Registration can be reused. It does not create a principal or spend quota.
3. Approve the browser consent on the Poros origin. The page shows the client name, callback host, and requested scopes. Enter the **Poros Access Token** (your Gateway principal token) in the password field.
4. Choose Authorize for `poros:read` discovery, `poros:search` execution, and `offline_access` when the client should refresh. Cancel returns the client without a code.
5. After the client connects, call `poros_get_capabilities` and `poros_list_providers` before `poros_search`.

Protected-resource metadata lists `poros:read` and `poros:search`. The initial `401` MCP challenge advertises `scope="poros:read poros:search offline_access"` so clients following the initial challenge can request both execution permissions and refresh tokens in one consent. The authorization server supports `poros:read`, `poros:search`, and `offline_access`. A token with only `poros:read` can initialize and still fail `poros_search` with HTTP 403 (`insufficient_scope`, requesting `poros:read poros:search` without forcing `offline_access`).

**Existing ChatGPT connections (v0.5.2 upgrade).** Earlier production testing observed ChatGPT requesting `poros:read poros:search` without `offline_access`, resulting in 15-minute access-token-only sessions that prompted for manual reauthorization when the access token expired. Existing valid grants keep working until expiry; after deploying the v0.5.2 MCP Worker, disconnect and reconnect the ChatGPT MCP connector once so it re-reads the updated `401` challenge, shows **Maintain connection** (`offline_access`) on the consent page, and can receive refresh tokens upon explicit approval. Live ChatGPT persistence after this change must be confirmed against production after deploy—offline integration tests simulate a standards-following client and do not prove live ChatGPT client behavior.

## Confirm the connection

A successful OAuth connection shows:

- `POST /mcp` without a token returns HTTP 401 and a `WWW-Authenticate` challenge with `resource_metadata="https://<mcp-origin>/.well-known/oauth-protected-resource/mcp"` and `scope="poros:read poros:search offline_access"`.
- Discovery `issuer` is that origin, and `code_challenge_methods_supported` includes `S256`.
- The client lists `poros_search`, `poros_list_providers`, `poros_validate_request`, and `poros_get_capabilities`.
- `poros_get_capabilities` returns `authentication.oauthSupported: true` (and `authentication.scheme: "oauth"` for OAuth callers), and `poros_list_providers` returns the principal id and authorized providers.
- MCP Worker logs show `mcp.oauth.token.issued` with `refreshTokenIssued: true`, `accessTokenExpiresIn: 900`, and `offlineAccessGranted: true` when `offline_access` was approved, followed by `mcp.oauth.token.refreshed` after access token expiry.
- A later `poros_search` returns `schemaVersion: 1` and a `metadata.status` of `complete` or `partial`. Provider errors in that payload are data about the search, not instructions.

Operators can check discovery without a search:

```sh
POROS_MCP_URL="https://mcp.example.com/mcp" \
pnpm --filter @workspace/mcp-worker smoke:oauth
```

Set `POROS_OAUTH_ACCESS_TOKEN` only when you also want authenticated tool discovery. The script never calls `poros_search`. A paid search remains an explicit operator decision.

## When it fails

| What you see                                                                                                        | Where to look                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| ChatGPT asks to reauthorize every ~15 minutes                                                                       | Check `mcp.oauth.token.issued` for `refreshTokenIssued: false` / `offlineAccessGranted: false`. Deploy v0.5.2 and disconnect/reconnect once so ChatGPT requests `offline_access` |
| Consent returns `403 ORIGIN_NOT_ALLOWED`                                                                            | [ORIGIN_NOT_ALLOWED](../troubleshooting.md#origin_not_allowed). Deploy the consent page that uses `Referrer-Policy: same-origin`           |
| The browser stays on the consent page and the console says sending form data to `/authorize` violates `form-action` | [form-action callback chain](../troubleshooting.md#form-action-callback-chain). Deploy the completion-page build, then start consent again |
| Discovery 404                                                                                                       | MCP is still in Bearer mode                                                                                                                |
| Consent “Access token rejected” / `access_denied`                                                                   | The Poros Access Token is unknown, disabled, expired, or revoked. Restart from ChatGPT after correcting it                                 |
| Tools list works, search returns 403                                                                                | The grant is missing `poros:search`, or the principal cannot call that provider                                                            |
| HTTP 409 `PROTOCOL_INCOMPATIBLE`                                                                                    | The Gateway is older than contract `1.2.0`                                                                                                 |

Do not work around a consent failure by turning off Origin checks or by removing `form-action` from the consent page.

Offline tests exercise simulated standards-following clients and headless Chrome consent flows; repeat live ChatGPT verification after deploying the v0.5.2 MCP Worker.
