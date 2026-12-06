# Poros Gateway HTTP API (`v1`)

All request, response, and error contracts are defined once in `@workspace/gateway-contracts` using Zod v4 and converted directly to OpenAPI 3.1.0 via `buildGatewayOpenApiDocument()`.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Minimal service liveness (`{ status: "ok", apiVersion: "v1" }`). |
| `GET` | `/v1/openapi.json` | Public | Machine-readable OpenAPI 3.1.0 specification generated from shared schemas. |
| `GET` | `/v1/capabilities` | Bearer | Caller-scoped provider list, operations, quota units, and public execution limits. |
| `POST` | `/v1/providers/:providerId/execute` | Bearer | Execute one validated, authorized provider operation (`search` or opt-in `expand`). |

## Authentication Header

```http
Authorization: Bearer <POROS_GATEWAY_TOKEN>
```

Tokens must never be passed in URL query parameters; requests containing credential-like query params (`token`, `api_key`, `authorization`, etc.) are rejected with `400 INVALID_REQUEST`.

## `GET /health`

Returns minimal liveness metadata with zero secrets, configuration, stack traces, or infrastructure identifiers:

```json
{
  "status": "ok",
  "apiVersion": "v1"
}
```

## `GET /v1/capabilities`

Returns only providers permitted for the authenticated principal:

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
  }
}
```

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

When an opportunity carries internal cleaned description text beyond the 2,000-character display `excerpt`, the Gateway may include an optional bounded `data.searchableContents` map (keyed by opportunity index, capped at 32 KiB per entry, secret-redacted). `@workspace/gateway-client` re-attaches it internally via `attachSearchableContent` and strips it before returning to `SearchEngine`.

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
    "retryAfterMs": 43200000
  }
}
```

| Error Code | HTTP Status | Meaning |
| --- | --- | --- |
| `INVALID_REQUEST` | `400` / `413` / `404` | Schema validation failure, forbidden option key, non-JSON Content-Type, query-param token, or body > 64 KiB. |
| `AUTHENTICATION_FAILED` | `401` | Missing, malformed, unknown, disabled, expired, or revoked Bearer token. |
| `AUTHORIZATION_FAILED` | `403` | Authenticated principal is not allowed to call the requested provider or operation. |
| `UNSUPPORTED_OPERATION` | `400` | Unknown provider or operation unsupported by the selected provider. |
| `RATE_LIMIT_EXCEEDED` | `429` | Location-local edge burst limit exceeded (`Retry-After` included). |
| `QUOTA_EXCEEDED` | `429` | Global daily principal or shared provider quota exceeded (`Retry-After` to next UTC midnight included). |
| `PROVIDER_UNAVAILABLE` | `503` | Provider disabled/blocked, missing credential binding, unsupported auth, or fail-closed quota DO error. |
| `PROVIDER_AUTH_FAILED` | `502` | Upstream provider rejected the Gateway's stored credential (`401`/`403`). |
| `PROVIDER_TIMEOUT` | `504` | Upstream request exceeded server timeout or was cancelled. |
| `UPSTREAM_FAILURE` | `502` | Upstream HTTP error, redirect rejection, invalid upstream payload, or oversized response. |
| `INTERNAL_ERROR` | `500` | Misconfigured server policy or unexpected internal Gateway error. |

## Provider Capability Support in Gateway v0.2

| Provider | Operations | Credentials Binding | Status |
| --- | --- | --- | --- |
| `exa` | `search` | `SECRET_EXA_API_KEY` | Supported |
| `firecrawl` | `search` | `SECRET_FIRECRAWL_API_KEY` | Supported |
| `greenhouse` | `search` | None (public boards, max 10/req) | Supported |
| `headcount-labs` | `search` | `SECRET_HEADCOUNTLABS_API_KEY` | Supported (ODbL 1.0 attribution preserved) |
| `jobo` | `search` | `SECRET_JOBO_API_KEY` | Supported |
| `jobpostings` | `search` | `SECRET_JOBPOSTINGS_API_KEY` | Supported |
| `jobspipe` | `search` | `SECRET_JOBSPIPE_API_KEY` (or `sandbox: true`) | Supported |
| `serpapi` | `search` | `SECRET_SERPAPI_API_KEY` | Supported |
| `theirstack` | `search` | `SECRET_THEIRSTACK_API_KEY` | Supported |
| `mock` | `search` | None | Local dev/test only (`GATEWAY_ENABLE_MOCK_PROVIDER=true`; forcibly disabled in production) |
| `openai-compatible` | `expand` | `SECRET_OPENAI_API_KEY` | Opt-in only when `GATEWAY_LLM_POLICY_JSON` enables fixed origin + `allowedModels` |
| `hiringcafe` | N/A | N/A | Blocked / deferred |
