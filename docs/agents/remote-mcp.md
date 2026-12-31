# Remote Streamable HTTP MCP Clients (`apps/mcp-worker`)

Remote MCP supports OAuth, hybrid, and Bearer authentication. Bearer is the default. Gateway contract `1.2.0` accepts signed per-request delegation. The Gateway client requests principal profile policy with `Poros-Capability-Features: profiles`. [Authorization flow and operations](../oauth.md)

Deploy and upgrade steps: [deployment](../deployment.md).

**Verification Status**:

- **Verified (offline)**: `@modelcontextprotocol/client` (`2025`-era and `2026-07-28` protocol negotiation), JSON and SSE framing, HTTP and Cloudflare Service Binding transports, Bearer and local OAuth delegation, sanitized structured diagnostics, and local multi-Worker Wrangler E2E (`pnpm --filter @workspace/mcp-worker test`, `test:e2e`, and `test:oauth-browser`).
- **Verified (production initialization, v0.3.1)**: `GET /health` (HTTP 200) on both Gateway and MCP Worker, `GET /v1/capabilities` with a valid Bearer token (HTTP 200), and `POST /mcp` `initialize` (HTTP 200 valid SSE JSON-RPC) after enabling `global_fetch_strictly_public`. That session did not exercise OAuth.
- **Verified (production, operator-reported, 2026-12-11)**: ChatGPT OAuth with Dynamic Client Registration and one real `poros_search`. Not re-run by documentation review. See [chatgpt.md](chatgpt.md).
- On 2026-12-19 the operator confirmed Gemini refresh followed by authenticated MCP calls. [Verify renewal after deployment](../oauth.md#verify-an-existing-oauth-deployment).
- OAuth and full tool sessions remain unverified in Cursor, Cursor Cloud, Grok, Claude, Codex and ChatGPT Work. Production Service Binding on a new account is still an operator step. CI does not deploy production.

## Choose an authentication method

| Client capability                             | Set `MCP_AUTH_MODE` | What the client sends                                                                           |
| --------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------- |
| Static header only                            | `bearer` or omit it | `Authorization: Bearer <Gateway principal token>`                                               |
| Browser OAuth and Dynamic Client Registration | `oauth`             | Nothing until the OAuth dance. Then `Authorization: Bearer <access token>`                      |
| Both, on one URL                              | `hybrid`            | OAuth access tokens, or a legacy principal token whose SHA-256 is in `MCP_LEGACY_TOKEN_DIGESTS` |

Use OAuth for ChatGPT. Use Bearer for the CLI-to-Gateway path and for MCP hosts that only support a static header. Hybrid keeps existing Bearer clients working while OAuth clients register. Do not send the Gateway principal token as the MCP access token in `oauth` mode. That token is typed into the consent form, and the Gateway checks it. The MCP Worker then gives the client a separate access token.

Gateway principal tokens are created with `pnpm --filter @workspace/gateway token:generate`. Only `tokenSha256` goes into the Gateway secret `GATEWAY_PRINCIPALS_JSON`. Details: [operations](../gateway/operations.md) and [configuration](../configuration.md).

A connection is valid when unauthenticated `POST /mcp` returns 401, `initialize` returns a JSON-RPC result, and `tools/list` includes the four Poros tools. Call the tools in this order:

1. `poros_get_capabilities` — version, filters, bounds, projections, profiles, and authentication metadata. This tool does not return `principalId`.
2. `poros_list_providers` — provider availability. In Gateway mode the result includes `principalId` and `allowedProfiles`.
3. `poros_validate_request` — schema and authorization, with no paid search.
4. `poros_search` — execute the request.

Operators choose the smoke that matches `MCP_AUTH_MODE`. `pnpm smoke:mcp-production` is the Bearer check: it requires `POROS_GATEWAY_TOKEN` and performs zero paid calls by default. It does not succeed against an OAuth-only MCP deployment. `pnpm --filter @workspace/mcp-worker smoke:oauth` checks OAuth discovery and performs no search. Hybrid deployments can run both. Details: [deployment verification](../deployment.md#g-post-deployment-verification). Failures: [troubleshooting](../troubleshooting.md).

## Production Incident Background (`v0.3.1` → `v0.3.2`)

During initial `v0.3.1` production integration, `apps/gateway` `/health` and `/v1/capabilities` (with a valid Bearer token) returned HTTP 200 and `apps/mcp-worker` `/health` returned HTTP 200, yet `POST /mcp` `initialize` returned:

```json
{
  "error": {
    "code": "GATEWAY_UNAVAILABLE",
    "message": "Unable to verify credentials with Poros Gateway."
  }
}
```

Adding Cloudflare's `global_fetch_strictly_public` compatibility flag resolved the initialization failure and produced an HTTP 200 SSE JSON-RPC response (`protocolVersion: "2025-06-18"`). This strongly indicates a same-account Cloudflare Worker-to-Worker `fetch()` routing limitation (note: the original underlying Cloudflare error payload was not captured during the incident, so a specific Cloudflare error code such as Error 1042 is not asserted as conclusively confirmed).

`v0.3.2` addresses this in three ways:

1. Persists `"compatibility_flags": ["global_fetch_strictly_public"]` in `apps/mcp-worker/wrangler.jsonc` and `wrangler.example.jsonc` so subsequent deployments never lose the verified HTTP workaround.
2. Introduces native **Cloudflare Service Binding** transport (`MCP_GATEWAY_TRANSPORT=service-binding` with `env.GATEWAY` bound to `poros-gateway-production`) as the recommended production Worker-to-Worker path while keeping portable `http` transport supported.
3. Adds sanitized internal diagnostic logging (`transport`, `failureKind`, `upstreamStatus`, `gatewayRequestId`) and an opt-in production smoke test (`pnpm smoke:mcp-production`).

## Architecture & Security Model

Target production architecture:

```text
External Agent
    │ Streamable HTTP MCP
    │   Bearer principal token, or OAuth access token
    ▼
Poros MCP Worker (apps/mcp-worker)
    │ Bearer mode: forward the principal token
    │ OAuth or hybrid OAuth path: Poros-Delegation (ECDSA P-256, ≤30s)
    │ Cloudflare Service Binding (env.GATEWAY)  [recommended in production]
    │   or Portable HTTPS fetch (MCP_GATEWAY_TRANSPORT=http + global_fetch_strictly_public)
    ▼
Poros Trusted Provider Gateway (apps/gateway)
    │ SHA-256 principal check, or delegation verification
    │ Secrets Store + allowlists + rate limits + quota
    ▼
Upstream Search Providers
```

`apps/mcp-worker` is a dedicated Cloudflare Worker (Hono + `@modelcontextprotocol/server@2.4.0` `createMcpHandler`) kept strictly separate from the Trusted Provider Gateway (`apps/gateway`):

- **MCP sessions stay stateless**: `POST /mcp` only. `GET` and `DELETE /mcp` return `405 Method Not Allowed`. There is no MCP session Durable Object.
- **OAuth state is separate**: `oauth` and `hybrid` add KV binding `OAUTH_KV` and SQLite Durable Object `OAUTH_STATE` (class `OAuthState`, migration `oauth-v1`). Bearer mode does not require them. The checked-in production template omits them until [rollout](../oauth.md#manual-rollout).
- **Zero upstream credentials**: `apps/mcp-worker` holds no upstream API keys, no Secrets Store bindings, and no `GATEWAY_PRINCIPALS_JSON`.
- **Service Binding is transport only (never an auth bypass)**: Every `/mcp` tool call is authorized before the Gateway runs a provider. Bearer mode forwards the principal token. OAuth mode replaces it with a `Poros-Delegation` credential. The Gateway still applies principal policy, rate limits, daily quotas, expiry or revocation, and Secrets Store isolation.
- **Per-request verification and capability reuse**: Bearer and OAuth both check the Gateway with read-only `GET /v1/capabilities` once per HTTP request (zero upstream credits, no cross-request token cache). OAuth signs that call. The capabilities object is reused for `poros_list_providers`, `poros_validate_request`, and `poros_search` in the same request.
- **Full-path transport consistency & fail-closed selection**: `MCP_GATEWAY_TRANSPORT` (`"service-binding"` or `"http"`, defaulting to `"http"` when unset for backward compatibility) is read strictly from operator-configured Worker bindings — never from request headers, query params, or tool arguments. Both authentication (`/v1/capabilities`) and all subsequent tool/provider/LLM/retry operations share the exact same resolved transport. Missing or invalid `env.GATEWAY` in `"service-binding"` mode fails closed with HTTP `503 GATEWAY_UNAVAILABLE` (`failureKind: "service_binding_missing"` or `"service_binding_invalid"`) and **never** falls back to public HTTP or Direct mode.
- **Origin header defense**: Requests without an `Origin` header (standard non-browser MCP clients) are permitted. A present `Origin` must match `MCP_ALLOWED_ORIGINS`, except an OAuth consent POST whose `Origin` is exactly `MCP_OAUTH_ISSUER`. Anything else, including `Origin: null`, is `403 ORIGIN_NOT_ALLOWED`. Do not allow a null or wildcard origin.
- **Full-lifecycle deadline & cancellation**: A single non-resetting host deadline (`MCP_REQUEST_DEADLINE_MS`, default `30000` ms) governs authentication, rate limiting, request body reading, MCP handler execution, Core/Gateway searches, response body consumption, and exact-once `mcpHandler.close()` cleanup.
- **Bounded streaming, buffering trade-off, & secret-leak guard**: Request bodies (default `64 KiB`, `413`) and MCP response streams (default `2 MiB`) are read incrementally with UTF-8 byte counting, strict `Content-Length` checks (never trusted alone), immediate reader cancellation, and sliding tail-overlap secret detection across chunk boundaries. `apps/mcp-worker` consumes and verifies the complete bounded MCP response before transmitting headers/body to preserve JSON/SSE framing and prevent leaking partial SSE frames prior to redaction checks.
- **Fail-closed edge rate limits & Service Binding IP caveat**:
  - `apps/mcp-worker` enforces per-client-IP (`cf-connecting-ip`) edge rate limits (`RL_MCP_PREAUTH`, `RL_MCP_UNAUTHENTICATED`) and per-principal burst limits (`RL_MCP_PRINCIPAL`), failing closed (`500` missing binding, `503` throwing binding) and ignoring spoofable forwarding headers (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`).
  - Under Service Binding, internal subrequests from `apps/mcp-worker` to `apps/gateway` do not carry end-user `cf-connecting-ip`. `apps/gateway` intentionally does **not** trust spoofable forwarding headers, so Gateway's pre-auth (`RL_PREAUTH`, `300/60s` per PoP) and unauthenticated (`RL_UNAUTHENTICATED`, `30/60s` per PoP) buckets aggregate Service Binding traffic under `unknown-caller` per PoP while per-principal burst limits (`RL_PRINCIPAL_STANDARD` / `RL_PRINCIPAL_RESTRICTED` / `RL_PRINCIPAL_EXPENSIVE`) and SQLite DO daily quotas remain keyed by verified `principalId`. Operators scaling high multi-tenant traffic through `apps/mcp-worker` should size `apps/gateway`'s `RL_PREAUTH` ceiling accordingly.

## Endpoints

| Method           | Path                                                                                    | Auth                                                                    | Purpose                                                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`            | `/health`                                                                               | Public                                                                  | Liveness. `status`, `service`, and `version` are always present. `version` is `POROS_VERSION` when set, otherwise the compiled application fallback. Optional identity fields: `appVersion`, `contractVersion`, `gitSha`, `buildId`, `workerVersionId`. `contractVersion` is the Gateway wire contract, not the application version. |
| `POST`           | `/mcp`                                                                                  | Bearer principal token, or OAuth access token when that mode is enabled | Stateless Streamable HTTP MCP for `2026-07-28` and `2025`-era clients.                                                                                                    |
| `GET` / `DELETE` | `/mcp`                                                                                  | Same as `POST` when the route is reached                                | `405 Method Not Allowed` (`Allow: POST`).                                                                                                                                 |
| `GET`            | `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` | Public. 404 in Bearer mode                                              | Protected-resource metadata. `resource` is `<issuer>/mcp`.                                                                                                                |
| `GET`            | `/.well-known/oauth-authorization-server`                                               | Public. 404 in Bearer mode                                              | Issuer metadata, including S256 and `/oauth/register`.                                                                                                                    |
| `POST`           | `/oauth/register`                                                                       | Public. 404 in Bearer mode                                              | Dynamic client registration.                                                                                                                                              |
| `GET` / `POST`   | `/authorize`                                                                            | Browser. 404 in Bearer mode                                             | Consent. `POST` requires the issuer `Origin`.                                                                                                                             |
| `POST`           | `/oauth/token`                                                                          | Client. 404 in Bearer mode                                              | Code exchange, refresh, and RFC 7009 revocation.                                                                                                                          |

OAuth routes exist only when `MCP_AUTH_MODE` is `oauth` or `hybrid`. Sequence diagrams are in [oauth.md](../oauth.md).

## Transport Configuration

| Variable / Binding      | Values                                                            | Purpose                                                                                                                                        |
| ----------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_GATEWAY_TRANSPORT` | `"service-binding"` \| `"http"` (default `"http"` when unset)     | Selects how `apps/mcp-worker` communicates with `apps/gateway`. Any other value fails closed (`500 INTERNAL_ERROR`).                           |
| `services` (`GATEWAY`)  | `{ "binding": "GATEWAY", "service": "poros-gateway-production" }` | Required in `"service-binding"` mode. Non-inheritable in Wrangler — must be defined in `env.production`.                                       |
| `MCP_GATEWAY_URL`       | `https://...` (or loopback `http://` in local dev)                | Required in `"http"` mode; optional in `"service-binding"` mode (can be kept for fast rollback to HTTP).                                       |
| `compatibility_flags`   | `["global_fetch_strictly_public"]`                                | Defined at top level of `wrangler.jsonc` (inherited by `env.production`) so portable HTTP deployments remain reliable on same-account Workers. |

## Local Development

1. Start the local Trusted Gateway Worker (`apps/gateway`) on `http://127.0.0.1:8787` (see [`docs/gateway/operations.md`](../gateway/operations.md)).
2. Copy `apps/mcp-worker/.dev.vars.example` to `apps/mcp-worker/.dev.vars` (never commit `.dev.vars`).
3. Build workspace dependencies and start the MCP Worker:
   ```sh
   pnpm --filter "@workspace/mcp-worker^..." build
   pnpm --filter @workspace/mcp-worker dev
   ```

## Connecting with the Official MCP TypeScript Client

```ts
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

const transport = new StreamableHTTPClientTransport(
  new URL("https://mcp.example.com/mcp"),
  {
    requestInit: {
      headers: {
        Authorization: `Bearer ${process.env.POROS_GATEWAY_TOKEN}`,
      },
    },
  },
);

const client = new Client({ name: "my-agent", version: "1.0.0" });
await client.connect(transport);
const tools = await client.listTools();
const result = await client.callTool({
  name: "poros_search",
  arguments: {
    query: "Frontend Engineer",
    providers: ["exa"],
    execution: { maxResults: 10, requestBudget: 2 },
  },
});
```

## Production Deployment & Migration (`HTTP` → `Service Binding`)

Current deploy, upgrade, and smoke workflows are in [deployment](../deployment.md). The commands below remain the transport-specific Gateway-then-MCP sequence.

> Never commit real production URLs, account IDs, Secrets Store IDs, or Bearer tokens into `wrangler.jsonc` or `wrangler.example.jsonc`. If you manage environment-specific values (custom routes, real `MCP_GATEWAY_URL`, or custom `MCP_ALLOWED_ORIGINS`), maintain them in an untracked local config override (e.g. `wrangler.production.local.jsonc` passed via `--config`) or reconcile Cloudflare dashboard overrides before running `wrangler deploy`, because Wrangler overwrites dashboard-only variables and compatibility flags on deploy.

### Deployment Order

Deploy both Workers from the **same git revision**. Deployment is ordered but not atomic; a partial failure requires operator recovery (finish the pair or roll both back).

Use the workflow in [deployment](../deployment.md#b-routine-redeployment-after-source-updates). If production uses operator overrides, pass the same `--config` for dry-run and deploy. Do not deploy the checked-in Bearer-safe template over an existing OAuth or hybrid host.

1. **Deploy `apps/gateway` first** (`poros-gateway-production`) so the target service exists for the Service Binding and external HTTP clients (CLI, Cursor Cloud) stay online:
   ```sh
   pnpm --filter poros-cli... build
   pnpm --filter @workspace/gateway exec wrangler deploy --dry-run --env production --outdir dist
   pnpm --filter @workspace/gateway exec wrangler deploy --env production
   ```
2. **Validate `apps/mcp-worker` production config** (verify `env.GATEWAY (poros-gateway-production)`, `MCP_GATEWAY_TRANSPORT="service-binding"`, and inherited `compatibility_flags: ["global_fetch_strictly_public"]`):
   ```sh
   pnpm --filter "@workspace/mcp-worker^..." build
   pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production --outdir dist
   ```
3. **Deploy `apps/mcp-worker`** when approved by an operator:
   ```sh
   pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
   ```
4. **Migrating an existing `v0.3.1` HTTP deployment**:
   - Confirm `poros-gateway-production` is deployed in the same Cloudflare account.
   - Keep `MCP_GATEWAY_URL` set to your production HTTPS Gateway URL (so rollback to `"http"` is a single variable change) and keep `global_fetch_strictly_public` enabled.
   - Deploy `v0.3.2` with `services: [{ binding: "GATEWAY", service: "poros-gateway-production" }]` and `MCP_GATEWAY_TRANSPORT="service-binding"`.
   - Run the production smoke test below to confirm end-to-end health, auth rejection, MCP initialization, tool discovery, provider listing, and request validation.

### Portable HTTP Deployment (Non-Service-Binding Mode)

If `apps/gateway` runs in a different Cloudflare account or external host:

- Set `MCP_GATEWAY_TRANSPORT="http"` and `MCP_GATEWAY_URL="https://gateway.yourdomain.com"` (`MCP_GATEWAY_ALLOW_INSECURE_LOCAL="false"`).
- Omit the `services` block and preserve `"compatibility_flags": ["global_fetch_strictly_public"]`.

## Production Smoke Tests

Select the smoke from [deployment verification](../deployment.md#g-post-deployment-verification). `pnpm smoke:mcp-production` authenticates with a Gateway principal Bearer token. Use it for `bearer` and `hybrid` MCP deployments. An OAuth-only deployment rejects that token on `/mcp`; verify those hosts with `smoke:oauth` instead. Default Bearer mode runs zero paid upstream provider requests:

```sh
POROS_GATEWAY_URL="https://gateway.yourdomain.com" \
POROS_MCP_URL="https://mcp.yourdomain.com/mcp" \
POROS_GATEWAY_TOKEN="<scoped-gateway-token>" \
pnpm smoke:mcp-production
```

Optional bounded real search (explicit opt-in only; enforces `maxResults: 3`, `requestBudget: 1`, `totalRequestBudget: 1`, `retries: 0` against an authorized, available provider):

```sh
POROS_GATEWAY_URL="https://gateway.yourdomain.com" \
POROS_MCP_URL="https://mcp.yourdomain.com/mcp" \
POROS_GATEWAY_TOKEN="<scoped-gateway-token>" \
POROS_SMOKE_ENABLE_REAL_SEARCH=true \
POROS_SMOKE_SEARCH_PROVIDER="<authorized-provider-id>" \
pnpm smoke:mcp-production
```

## Troubleshooting & Structured Logs

`apps/mcp-worker` emits structured objects to Cloudflare Workers Logs. Default console output is one object per event, not a JSON string. Injected HTTP test sinks still receive the historical allowlisted HTTP/OAuth object and honor `POROS_LOG_LEVEL`, including `silent`. Search diagnostics use `searchLogSink` when provided; otherwise they write to the default console. Application logs never include raw `Authorization` headers, tokens, API keys, queries, response bodies, or Gateway URLs. Cloudflare invocation logs are generated by the platform and are not rewritten by Poros.

`POROS_LOG_LEVEL` defaults to `info` in production and `debug` locally. Search provider details for normal completions are `debug` and stay hidden at the production default. Abnormal provider timeouts or upstream failures are `warn` and remain visible.

A remote `poros_search` can finish with HTTP 200 while `search.completed` reports `searchStatus=partial` or `search.failed` reports a tool or provider failure. Use the MCP `requestId` to find those events, then search Gateway logs for the same value in `correlationId`. `gatewayRequestId` on `mcp.request.completed` is the Gateway request used during authentication, not every later provider call. When Core has already created `metadata.executionId`, search events include that id.

See [Gateway operations](../gateway/operations.md#10-structured-worker-logs-and-search-diagnostics) for the correlation walkthrough and a partial-timeout example.

HTTP and OAuth failures still emit one sanitized entry such as:

```json
{
  "event": "mcp.auth.gateway_unavailable",
  "requestId": "9a7d...",
  "gatewayRequestId": "4f2c...",
  "transport": "service-binding",
  "failureKind": "gateway_http_error",
  "upstreamStatus": 503,
  "method": "POST",
  "route": "/mcp",
  "status": 503,
  "durationMs": 42,
  "errorCode": "GATEWAY_UNAVAILABLE"
}
```

| `failureKind`              | Meaning & Remediation                                                                                                                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol_incompatible`    | MCP Worker minimum Gateway contract is newer than the deployed Gateway. Deploy matching Worker revisions from the same SHA, or roll back to a compatible pair.                                             |
| `quota_exhausted`          | Gateway daily quota exceeded (distinct from burst rate limiting).                                                                                                                                          |
| `authorization_rejected`   | Authenticated principal is not authorized for the requested operation.                                                                                                                                     |
| `service_binding_missing`  | `MCP_GATEWAY_TRANSPORT="service-binding"` is set but `env.GATEWAY` is not bound. Verify `env.production.services` in `wrangler.jsonc` and redeploy with `--env production`.                                |
| `service_binding_invalid`  | `env.GATEWAY` binding does not expose `.fetch()`. Check Worker binding configuration.                                                                                                                      |
| `cloudflare_infra_error`   | Non-Gateway Cloudflare infrastructure error (`520`–`530` or Cloudflare edge error response without Poros `X-Request-Id`). Verify `global_fetch_strictly_public` in HTTP mode or switch to Service Binding. |
| `transport_error`          | Network/transport failure before receiving an HTTP response (`upstreamStatus` omitted). Check Gateway availability or Service Binding target name.                                                         |
| `gateway_http_error`       | Gateway responded with a structured HTTP error (`upstreamStatus` and `gatewayRequestId` recorded). Correlate `gatewayRequestId` in `apps/gateway` Workers Logs.                                            |
| `invalid_gateway_response` | Non-JSON, unexpected redirect (`3xx`), or oversized Gateway response (`upstreamStatus` recorded). Check routing/proxy in front of Gateway.                                                                 |
| `schema_validation_failed` | Gateway returned HTTP 200 JSON that did not match expected v1 contracts. Check version skew between `apps/mcp-worker` and `apps/gateway`.                                                                  |
| `auth_rejected`            | Missing, malformed, invalid, expired, or revoked Bearer token (`401`).                                                                                                                                     |
| `rate_limited`             | Gateway returned `429` (`RATE_LIMIT_EXCEEDED` / `QUOTA_EXCEEDED`). Check principal tier limits and `RL_PREAUTH` ceiling.                                                                                   |
| `timeout` / `cancelled`    | Request exceeded `MCP_REQUEST_DEADLINE_MS` (`504`) or caller disconnected (`408`).                                                                                                                         |

## Rollback to Portable HTTP Transport

1. **Fast config rollback** (keep `v0.3.2` code, switch transport back to HTTP):
   - Set `MCP_GATEWAY_TRANSPORT="http"` and verify `MCP_GATEWAY_URL="https://gateway.yourdomain.com"` and `"compatibility_flags": ["global_fetch_strictly_public"]`.
   - Deploy with the same configuration used for the current host. See [deployment](../deployment.md#b-routine-redeployment-after-source-updates).
2. **Full Worker version rollback**:
   ```sh
   pnpm --filter @workspace/mcp-worker exec wrangler deployments list --env production
   pnpm --filter @workspace/mcp-worker exec wrangler rollback --env production
   ```
   After rollback, run the smoke that matches the restored `MCP_AUTH_MODE`. See [deployment verification](../deployment.md#g-post-deployment-verification).
   > Note: Rolling back to a `v0.3.1` deployment without `global_fetch_strictly_public` in `wrangler.jsonc` requires confirming the compatibility flag remains enabled in Cloudflare dashboard runtime settings.
