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

### Repeated authorization

On 2026-12-19 an observed ChatGPT authorization requested read and search without `offline_access`. That combination works until the access token expires (default 15 minutes). The absence of a refresh token could explain frequent prompts. The production Gemini refresh reported that day shows a client can renew an eligible grant. It does not establish which scopes ChatGPT will select.

The initial challenge now requests all three scopes. Protected-resource metadata lists only read and search. If an old connection has no refresh token, disconnect Poros once in ChatGPT, reconnect using the steps above and look for **Maintain connection** before approving. If absent, the client can still connect for the approved operations. The server cannot add offline access to an existing authorization. Ask the operator to check [issuance and refresh events](../troubleshooting.md#oauth-connection-diagnostics). A read-only grant still receives 403 on search.

[View the consent page with all three permissions](../images/oauth-consent.png). The screenshot uses a synthetic client and a local callback.

## Confirm the connection

A successful OAuth connection shows:

- `POST /mcp` without a token returns HTTP 401 and a `WWW-Authenticate` challenge whose `resource_metadata` URL is `https://<mcp-origin>/.well-known/oauth-protected-resource/mcp`.
- Discovery `issuer` is that origin, and `code_challenge_methods_supported` includes `S256`.
- The client lists `poros_search`, `poros_list_providers`, `poros_validate_request`, and `poros_get_capabilities`.
- `poros_get_capabilities` reports `scheme=oauth` and `oauthSupported=true`. Use `poros_list_providers` to check provider authorization.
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
| Consent returns `403 ORIGIN_NOT_ALLOWED`                                                                            | [ORIGIN_NOT_ALLOWED](../troubleshooting.md#origin_not_allowed). Deploy the consent page that uses `Referrer-Policy: same-origin`           |
| The browser stays on the consent page and the console says sending form data to `/authorize` violates `form-action` | [form-action callback chain](../troubleshooting.md#form-action-callback-chain). Deploy the completion-page build, then start consent again |
| Discovery 404                                                                                                       | MCP is still in Bearer mode                                                                                                                |
| Consent “Access token rejected” / `access_denied`                                                                   | The Poros Access Token is unknown, disabled, expired, or revoked. Restart from ChatGPT after correcting it                                 |
| Tools list works, search returns 403                                                                                | The grant is missing `poros:search`, or the principal cannot call that provider                                                            |
| HTTP 409 `PROTOCOL_INCOMPATIBLE`                                                                                    | The Gateway is older than contract `1.2.0`                                                                                                 |

Do not work around a consent failure by turning off Origin checks or by removing `form-action` from the consent page.

The reported ChatGPT connection used the earlier consent build. ChatGPT’s callback is a single hop, so that build could finish. This completion-page build was exercised in Chrome against a direct callback and a local multi-hop stand-in. Repeat the [live client checks](../oauth.md#verify-an-existing-oauth-deployment) after deployment.
