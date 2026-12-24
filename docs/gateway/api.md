# Poros Gateway HTTP API (`v1`)

The Gateway HTTP API version is `v1`. That path version is independent of the application release, the Gateway wire contract, and the search result `schemaVersion`.

Current Gateway contract is `1.2.0` (`GATEWAY_CONTRACT_VERSION` in `@workspace/gateway-contracts`). Contract `1.2.0` accepts signed per-request delegation and returns `allowedProfiles` when the caller sends `Poros-Capability-Features: profiles`. The official Gateway client always sends that header. [Authorization flow and operations](../oauth.md)

Distinguish these identifiers:

| Identifier | Where it appears | Meaning |
| --- | --- | --- |
| Application version | `appVersion` on `/health` and `/v1/capabilities` | Runtime `POROS_VERSION`, or the compiled fallback |
| HTTP API version | `apiVersion: "v1"` | Gateway URL and OpenAPI major |
| Gateway contract version | `contractVersion` | Wire compatibility (`1.2.0` in this tree) |
| Search/result schema version | Search result `schemaVersion: 1` | Core result envelope, not a Gateway field |
| Cloudflare Worker deployment identity | optional `workerVersionId` | Cloudflare version metadata, not the application version |


All request, response, and error contracts are defined once in `@workspace/gateway-contracts` using Zod v4 and converted directly to OpenAPI 3.1.0 via `buildGatewayOpenApiDocument()`.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Minimal service liveness plus additive safe identity fields (`apiVersion`, optional `appVersion` / `contractVersion` / `gitSha` / `buildId` / `workerVersionId`). |
| `GET` | `/v1/openapi.json` | Public | Machine-readable OpenAPI 3.1.0 specification generated from shared schemas. |
| `GET` | `/v1/capabilities` | Bearer or `Poros-Delegation` | Caller-scoped provider list, operations, quota units, and public execution limits. |
| `POST` | `/v1/providers/:providerId/execute` | Bearer or `Poros-Delegation` | Execute one validated, authorized provider operation (`search` or opt-in `expand`). |

## Authentication

Public callers of the Gateway HTTPS API, including the CLI in Gateway mode and MCP in Bearer mode, send a principal token:

```http
Authorization: Bearer <POROS_GATEWAY_TOKEN>
```

The MCP Worker uses a different credential on the OAuth path. After it verifies an OAuth access token, it signs a short-lived `Poros-Delegation` header. The Gateway verifies issuer, audience, key id, expiry, method, path, and body hash, then applies the same principal policy. External agents never send `Poros-Delegation` themselves.

Tokens must never be passed in URL query parameters; requests containing credential-like query params (`token`, `api_key`, `authorization`, etc.) are rejected with `400 INVALID_REQUEST`.

## `GET /health`

Returns minimal liveness metadata with zero secrets, configuration, stack traces, or infrastructure identifiers. Kept intentionally lightweight and exempt from strict API abuse counters (`RL_PREAUTH` / `RL_UNAUTHENTICATED`) so health probes are never disrupted; zone-level Cloudflare WAF/DDoS controls protect the origin in production.

```json
{
  "status": "ok",
  "apiVersion": "v1",
  "service": "poros-gateway",
  "appVersion": "0.5.5",
  "contractVersion": "1.2.0"
}
```

`appVersion` here is an illustrative application version. A deployed Worker reports the `POROS_VERSION` from its own configuration, which may differ from this example. `contractVersion` `1.2.0` is the current Gateway wire contract.

Optional identity fields are omitted when unavailable (for example local runs without Cloudflare `version_metadata`). They never include account IDs, Secrets Store IDs, credentials, or authorization policies. `contractVersion` is independent of `apiVersion` (`v1`) and of the application release version.

## `GET /v1/capabilities`

Returns only providers and operations authorized for the authenticated principal. Providers for which the principal has no permitted operation are omitted, and `allowedModels` is included only when `expand` is permitted and enabled by server policy. `available` reflects server-configured environment availability — no live upstream provider requests are made to generate `/v1/capabilities`.

```json
{
  "apiVersion": "v1",
  "principalId": "agent-1",
  "providers": [
    {
      "id": "exa",
      "category": "web-search",
      "operations": ["search"],
      "capabilities": { "pagination": false, "filters": [] },
      "available": true,
      "requiresConfig": false,
      "fixture": false,
      "quotaUnits": { "search": 1 }
    }
  ],
  "limits": {
    "maxRequestBodyBytes": 65536,
    "maxResponseBodyBytes": 2097152,
    "maxPageSize": 50,
    "maxTimeoutMs": 10000
  },
  "contractVersion": "1.2.0",
  "appVersion": "0.5.5",
  "service": "poros-gateway"
}
```

`appVersion` here is illustrative. Live responses report the deployed `POROS_VERSION`. Older Gateways may omit `contractVersion`; clients treat a missing value as baseline `1.0.0` for rolling-upgrade compatibility.

## `POST /v1/providers/:providerId/execute`

### Search Request

```json
{
  "operation": "search",
  "input": {
    "query": {
      "text": "React developer",
      "filters": { "remote": true }
    },
    "cursor": null,
    "limit": 20,
    "unit": { "id": "unit-0", "group": "ats" },
    "options": { "scopeStrategy": "per-scope", "scopes": ["ats"] }
  }
}
```

### Search Response (`200 OK`)

```json
{
  "requestId": "550e8400-e29b-41d4-a716-446655440000",
  "provider": "exa",
  "operation": "search",
  "data": {
    "opportunities": [],
    "nextCursor": null,
    "errors": [],
    "usage": {
      "requests": 1,
      "retries": 0,
      "modelInvocations": 0,
      "inputTokens": null,
      "outputTokens": null,
      "reportedCost": null,
      "estimatedCost": null
    }
  },
  "metadata": {
    "durationMs": 120,
    "quotaUnits": 1
  }
}
```

When an opportunity carries internal cleaned description text beyond the 2,000-character display `excerpt`, the Gateway may include an optional bounded `data.searchableContents` map (keyed by opportunity index, capped at 32 KiB per entry, control-character sanitized, and secret-redacted). `@workspace/gateway-client` re-attaches it internally via `attachSearchableContent` and strips it before returning to `SearchEngine`.

### Optional Query Expansion Request (`openai-compatible` only when enabled)

```json
{
  "operation": "expand",
  "input": {
    "query": "Frontend Engineer",
    "model": "gpt-4o-mini"
  }
}
```

## Error Envelope & Machine-Readable Error Codes

```json
{
  "requestId": "550e8400-e29b-41d4-a716-446655440000",
  "error": {
    "code": "QUOTA_EXCEEDED",
    "message": "Daily execution quota exceeded.",
    "retryable": false,
    "retryAfterMs": 43200000,
    "source": "gateway",
    "provider": "exa",
    "scope": "ats",
    "usage": {
      "upstreamDispatched": false,
      "requests": 0
    }
  }
}
```

`error.usage.upstreamDispatched` and optional `error.usage.requests` / `error.usage.uncertain` explicitly distinguish pre-dispatch Gateway rejections (`upstreamDispatched: false, requests: 0`) from upstream requests that were dispatched (`upstreamDispatched: true`) so clients never fabricate usage metrics.

| Error Code | HTTP Status | Meaning |
| --- | --- | --- |
| `INVALID_REQUEST` | `400` / `413` / `404` | Pre-dispatch schema validation failure, forbidden/nested option key, invalid cursor/unit, non-JSON `Content-Type`, query-param token, or body > 64 KiB. |
| `AUTHENTICATION_FAILED` | `401` | Missing, oversized, malformed, unknown, disabled, expired, or revoked Bearer token. |
| `AUTHORIZATION_FAILED` | `403` | Authenticated principal is not allowed to call the requested provider or operation. |
| `PROTOCOL_INCOMPATIBLE` | `409` | Client/Gateway wire-contract versions are incompatible (non-retryable; upgrade or roll back to a compatible pair). |
| `UNSUPPORTED_OPERATION` | `400` | Unknown provider or operation unsupported by the selected provider. |
| `REQUEST_CANCELLED` | `408` | Request was cancelled by the caller. |
| `RATE_LIMIT_EXCEEDED` | `429` | Location-local edge burst limit exceeded (`RL_PREAUTH`, `RL_UNAUTHENTICATED`, `RL_PRINCIPAL_STANDARD`, `RL_PRINCIPAL_RESTRICTED`, or `RL_PRINCIPAL_EXPENSIVE`; `Retry-After` included). |
| `QUOTA_EXCEEDED` | `429` | Global daily principal, shared provider, or principal-provider quota exceeded (`Retry-After` to next UTC midnight included). |
| `PROVIDER_UNAVAILABLE` | `503` | Pre-dispatch Gateway unavailability: provider disabled/blocked, missing credential binding, unsupported auth, failing rate-limit binding, or fail-closed quota DO error. |
| `PROVIDER_AUTH_FAILED` | `502` | Upstream provider rejected the Gateway's stored credential (`401`/`403`). |
| `UPSTREAM_RATE_LIMITED` | `502` | Upstream provider returned HTTP `429` (retryable; `Retry-After` preserved). |
| `UPSTREAM_CREDIT_EXHAUSTED` | `502` | Upstream provider returned HTTP `402` (non-retryable billing/credit exhaustion). |
| `UPSTREAM_INVALID_REQUEST` | `502` | Upstream provider rejected the dispatched request (`400`/`422`). |
| `UPSTREAM_INVALID_RESPONSE` | `502` | Upstream returned invalid JSON, invalid schema, redirect (`3xx`), secret-tainted data, or oversized response. |
| `UPSTREAM_UNAVAILABLE` | `503` | Upstream provider transport failure or `5xx` status (`retryable` preserved from upstream). |
| `PROVIDER_TIMEOUT` | `504` | Upstream request or Gateway Client full-lifecycle deadline exceeded. |
| `UPSTREAM_FAILURE` | `502` | Generic upstream failure or unexpected Gateway redirect rejection. |
| `INTERNAL_ERROR` | `500` | Misconfigured server policy (including missing rate-limit bindings or duplicate principal digests), quota reservation conflict, or unexpected internal Gateway error. |

## Provider capability support

| Provider | Operations | Credentials Binding | Status |
| --- | --- | --- | --- |
| `exa` | `search` | `SECRET_EXA_API_KEY` | Supported (`searchType: "deep"` reserves 3x units; `"deep-lite"` reserves 2x units) |
| `firecrawl` | `search` | `SECRET_FIRECRAWL_API_KEY` | Supported (`contentMode: "markdown"` reserves `1 + ceil(limit/10)` units) |
| `greenhouse` | `search` | None (public boards, max 10/req) | Supported |
| `headcount-labs` | `search` | `SECRET_HEADCOUNTLABS_API_KEY` | Supported (ODbL 1.0 attribution preserved) |
| `jobo` | `search` | `SECRET_JOBO_API_KEY` | Supported (max 20 `sources`) |
| `jobpostings` | `search` | `SECRET_JOBPOSTINGS_API_KEY` | Supported |
| `jobspipe` | `search` | `SECRET_JOBSPIPE_API_KEY` (or `sandbox: true`) | Supported (max 20 `sources`) |
| `serpapi` | `search` | `SECRET_SERPAPI_API_KEY` | Supported |
| `theirstack` | `search` | `SECRET_THEIRSTACK_API_KEY` | Supported (max 50 `countryCodes`) |
| `mock` | `search` | None | Local dev/test only (`GATEWAY_ENABLE_MOCK_PROVIDER=true`; forcibly disabled in production) |
| `openai-compatible` | `expand` | `SECRET_OPENAI_API_KEY` | Opt-in only when `GATEWAY_LLM_POLICY_JSON` enables fixed origin + `allowedModels` |
| `hiringcafe` | N/A | N/A | Blocked / deferred |

## Optional Exa follow-ups

Upgrade the Gateway before enabling [provider follow-ups](../search-quality.md). Each internal `input.followUp` runs as a separate authorized Exa `search` operation through the existing Bearer or delegation path. The Gateway validates options, batch size and URL safety before reserving quota. Enrichment reserves `base × (1 + URL count)`. Discovery reserves `base × seed count × (1 + configured subpages per seed)`. Reservations are conservative even when the page cap reduces fan-out. These units are independent of dollar estimates. Client-facing MCP arguments contain only provider settings. Snapshot collection runs separately in local evaluation tooling.
