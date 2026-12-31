# Poros Gateway Operations & Deployment Guide

This guide covers local development, Cloudflare resource provisioning, Secrets Store configuration, token management, rotation, and Gateway rollback for `apps/gateway`. First-time deploy, routine upgrades, and smoke selection are in [deployment.md](../deployment.md). The field-by-field reference is [configuration.md](../configuration.md). MCP OAuth rollout is [oauth.md](../oauth.md). Gateway contract `1.2.0` accepts signed per-request delegation.

Wrangler does not copy top-level `vars`, KV namespaces, or Durable Object bindings into `env.production`. Put `GATEWAY_DELEGATION_ISSUER` and `GATEWAY_DELEGATION_AUDIENCE` in the Gateway environment you deploy. `GATEWAY_PRINCIPALS_JSON` is a Gateway secret, not an MCP Worker variable, and not a checked-in `var`. The MCP Worker’s copies of the issuer and audience are `MCP_OAUTH_ISSUER` and `MCP_DELEGATION_AUDIENCE`, plus `MCP_DELEGATION_KID`. They must match the Gateway values and are also not inherited from the top-level MCP config. The OAuth KV binding name is `OAUTH_KV` on the MCP Worker only.

> Never commit real Secrets Store IDs, `.dev.vars`, plaintext Gateway tokens, or upstream provider API keys to version control.

## 1. Create Cloudflare Resources

Before deploying to production, ensure your Cloudflare account has:

- A Workers Paid plan (recommended for SQLite-backed Durable Objects and Secrets Store production limits).
- A Cloudflare Secrets Store (the default store is created automatically in the Cloudflare dashboard under **Secrets Store**, or via Wrangler):

```sh
pnpm --filter @workspace/gateway exec wrangler secrets-store store create poros-gateway --remote
pnpm --filter @workspace/gateway exec wrangler secrets-store store list --remote
```

Copy the resulting `<STORE_ID>` into the `env.production.secrets_store_secrets` entries of `apps/gateway/wrangler.jsonc` (keeping placeholder IDs in public templates).

## 2. Configure Secrets Store & Register Upstream Provider Secrets

Create each upstream provider API key in Secrets Store with `--scopes workers --remote` (Wrangler prompts securely without placing secrets in shell history):

```sh
pnpm --filter @workspace/gateway exec wrangler secrets-store secret create <STORE_ID> --name POROS_EXA_API_KEY --scopes workers --remote
pnpm --filter @workspace/gateway exec wrangler secrets-store secret create <STORE_ID> --name POROS_FIRECRAWL_API_KEY --scopes workers --remote
pnpm --filter @workspace/gateway exec wrangler secrets-store secret create <STORE_ID> --name POROS_HEADCOUNTLABS_API_KEY --scopes workers --remote
pnpm --filter @workspace/gateway exec wrangler secrets-store secret create <STORE_ID> --name POROS_JOBO_API_KEY --scopes workers --remote
pnpm --filter @workspace/gateway exec wrangler secrets-store secret create <STORE_ID> --name POROS_JOBPOSTINGS_API_KEY --scopes workers --remote
pnpm --filter @workspace/gateway exec wrangler secrets-store secret create <STORE_ID> --name POROS_JOBSPIPE_API_KEY --scopes workers --remote
pnpm --filter @workspace/gateway exec wrangler secrets-store secret create <STORE_ID> --name POROS_SERPAPI_API_KEY --scopes workers --remote
pnpm --filter @workspace/gateway exec wrangler secrets-store secret create <STORE_ID> --name POROS_THEIRSTACK_API_KEY --scopes workers --remote
# Optional (only if enabling bounded LLM query expansion):
pnpm --filter @workspace/gateway exec wrangler secrets-store secret create <STORE_ID> --name POROS_OPENAI_API_KEY --scopes workers --remote
```

Only secrets for providers you intend to serve are required; unconfigured providers fail safely with `503 PROVIDER_UNAVAILABLE`.

## 3. Generate Gateway Tokens & Configure Principal Policies

Generate a high-entropy token and its SHA-256 hex digest:

```sh
pnpm --filter @workspace/gateway token:generate
```

Record **only** `tokenSha256` inside your principal policy JSON (deliver the plaintext `token` securely to the caller). Both `id` and `tokenSha256` must be unique across all principals; duplicate IDs or duplicate token digests cause policy validation to fail closed.

```json
{
  "schemaVersion": 1,
  "principals": [
    {
      "id": "agent-prod-1",
      "enabled": true,
      "tokenSha256": "<64-char-hex-sha256>",
      "expiresAt": "2027-01-01T00:00:00Z",
      "allowedProviders": ["exa", "greenhouse", "jobspipe"],
      "allowedOperations": ["search"],
      "rateLimitTier": "standard",
      "dailyQuotaUnits": 500,
      "providerDailyQuotaOverrides": { "exa": 100 }
    }
  ]
}
```

Ensure all five `ratelimits` bindings (`RL_UNAUTHENTICATED`, `RL_PRINCIPAL_STANDARD`, `RL_PRINCIPAL_EXPENSIVE`, `RL_PRINCIPAL_RESTRICTED`, `RL_PREAUTH`) remain configured in `apps/gateway/wrangler.jsonc` for every environment; missing bindings fail closed with `500 INTERNAL_ERROR`.

Upload `GATEWAY_PRINCIPALS_JSON` as a Worker secret (never in `vars` or `wrangler.jsonc`):

```sh
pnpm --filter @workspace/gateway exec wrangler secret put GATEWAY_PRINCIPALS_JSON --env production
```

## 4. Local Development (No Production Credentials Required)

1. Copy `apps/gateway/.dev.vars.example` to `apps/gateway/.dev.vars` (git-ignored) and paste a generated `tokenSha256`.
2. Optionally seed local simulated Secrets Store values (omit `--remote` to write to local Miniflare state only):
   ```sh
   pnpm --filter @workspace/gateway exec wrangler secrets-store secret create 00000000000000000000000000000000 --name POROS_EXA_API_KEY --scopes workers
   ```
3. Build workspace libraries and start the local Worker:
   ```sh
   pnpm --filter poros-cli... build
   pnpm --filter @workspace/gateway dev
   ```
4. Test with the Poros CLI against localhost (explicit local HTTP opt-in required):
   ```sh
   POROS_EXECUTION_MODE=gateway \
   POROS_GATEWAY_URL=http://127.0.0.1:8787 \
   POROS_GATEWAY_TOKEN=<generated-token> \
   POROS_GATEWAY_ALLOW_INSECURE_LOCAL=true \
   pnpm poros search "Frontend" --providers mock --format json
   ```

## 5. Validate Build & Deploy to Production

Validate packaging and bindings offline before deploying:

```sh
pnpm --filter @workspace/gateway... build
pnpm --filter @workspace/gateway typecheck
pnpm --filter @workspace/gateway lint
pnpm --filter @workspace/gateway test
pnpm --filter @workspace/gateway exec wrangler deploy --dry-run --env production
```

If this Gateway uses an operator override, dry-run and deploy with that same `--config`. See [deployment](../deployment.md#b-routine-redeployment-after-source-updates).

Deploy when explicitly approved by an operator (always deploy `apps/gateway` **before** `apps/mcp-worker` so the `poros-gateway-production` Service Binding target is live):

```sh
pnpm --filter @workspace/gateway exec wrangler deploy --env production
```

> **Preserving environment-specific configuration**: Wrangler overwrites dashboard-configured variables, routes, and compatibility flags on deploy. A named environment also does not inherit top-level `vars`, `kv_namespaces`, or `durable_objects`. Keep real Secrets Store IDs, custom routes, and production `MCP_GATEWAY_URL` values in an untracked local override config (passed via `--config`) or reconcile dashboard settings before redeploying. Do not silence an inheritance warning by copying the local `MCP_OAUTH_ISSUER` placeholder into production. Do not deploy the checked-in Bearer-safe MCP template over an existing OAuth or hybrid configuration.

### Per-Provider Timeout Overrides (`v0.3.3`)

Keep `GATEWAY_MAX_TIMEOUT_MS` conservative (`10000` ms) for fast structured job-search APIs and grant bounded per-provider overrides via `GATEWAY_PROVIDER_TIMEOUTS_JSON` (capped at `25000` ms in `@workspace/gateway-contracts`):

```json
{
  "GATEWAY_MAX_TIMEOUT_MS": "10000",
  "GATEWAY_PROVIDER_TIMEOUTS_JSON": "{\"serpapi\":20000}"
}
```

- `/v1/capabilities` exposes `limits.providerMaxTimeoutMs` scoped strictly to providers the authenticated principal is authorized to search.
- `POST /v1/providers/:providerId/execute` accepts an optional `input.timeoutMs` which is always clamped to the server-configured ceiling for that provider (`Math.min(requestedTimeoutMs, providerMaxTimeoutFor(config, providerId))`).
- Structured logs and sanitized error envelopes record `timeoutMs`, `upstreamDurationMs`, and `timeoutStage` (`"upstream_provider"` when an upstream provider call times out) without exposing credentials, headers, or upstream URLs.

### Remote MCP Worker Service Binding & Rate-Limiting Notes

When `apps/mcp-worker` connects to `apps/gateway` via Cloudflare Service Binding (`services: [{ binding: "GATEWAY", service: "poros-gateway-production" }]`, `MCP_GATEWAY_TRANSPORT="service-binding"`):

- **Public HTTP remains active**: `apps/gateway` continues serving external HTTPS callers (CLI, Cursor Cloud Agents, and HTTP-mode MCP Workers) unchanged.
- **No auth bypass**: Bearer mode forwards `Authorization: Bearer <token>` on `/v1/capabilities` and `/v1/providers/:id/execute`. OAuth mode sends `Poros-Delegation` instead of the access token. In both cases `apps/gateway` enforces principal policy, provider and operation allowlists, Secrets Store isolation, and SQLite DO daily quotas.
- **IP-based buckets under Service Binding**: Internal Service Binding subrequests do not carry end-user `cf-connecting-ip`, and `apps/gateway` intentionally ignores spoofable forwarding headers (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`). Consequently, `RL_PREAUTH` (`300/60s` per PoP) and `RL_UNAUTHENTICATED` (`30/60s` per PoP) count Service Binding calls in the shared `unknown-caller` bucket per PoP, while per-end-user IP protection runs on `apps/mcp-worker` (`RL_MCP_PREAUTH`, `RL_MCP_UNAUTHENTICATED`) and per-principal limits (`RL_PRINCIPAL_*`) remain keyed by verified `principalId`.
- **Post-deploy smoke & identity verification**: After deploying both Workers from the same git revision, confirm Gateway and MCP `/health` identity fields (`appVersion`, `contractVersion`, optional `gitSha` / `buildId` / `workerVersionId`) and run the smoke that matches `MCP_AUTH_MODE`. See [deployment verification](../deployment.md#g-post-deployment-verification). Automated GitHub Actions production deploy remains deferred.

## 6. Configure Poros CLI for the Deployed Gateway

In the caller's environment (zero upstream provider API keys needed):

```sh
export POROS_EXECUTION_MODE=gateway
export POROS_GATEWAY_URL=https://your-gateway.example.com
export POROS_GATEWAY_TOKEN="<caller-token>"

poros providers list
poros search "Frontend Engineer" --providers exa,jobspipe --format json
```

## 7. Rotate Credentials & Revoke Access

- **Rotate an upstream provider API key**: Update the secret in Cloudflare Secrets Store (`wrangler secrets-store secret update <STORE_ID> --secret-id <SECRET_ID> --remote`). Because `apps/gateway` resolves secrets per request without cross-request caching, new requests pick up the rotated value immediately without redeploying.
- **Rotate a Gateway token**: Add a second principal entry (or swap `tokenSha256`) in `GATEWAY_PRINCIPALS_JSON` and run `wrangler secret put GATEWAY_PRINCIPALS_JSON --env production`.
- **Revoke a Gateway token immediately**: Set `"enabled": false` or set `"revokedAt"` to the current ISO-8601 UTC timestamp (or remove the principal entry) and re-upload `GATEWAY_PRINCIPALS_JSON`.

## 8. Roll Back a Failed Deployment

Rollback is **not atomic across the two Workers**. Capture previous deployment identifiers before changing production:

```sh
pnpm --filter @workspace/gateway exec wrangler deployments list --env production
pnpm --filter @workspace/mcp-worker exec wrangler deployments list --env production
```

When reverting a coordinated release pair, restore a **compatible** combination (prefer the prior same-commit pair):

1. Roll back the MCP Worker first so agents stop calling a partially upgraded path:
   ```sh
   pnpm --filter @workspace/mcp-worker exec wrangler rollback --env production
   ```
2. Roll back the Gateway to the matching prior deployment:
   ```sh
   pnpm --filter @workspace/gateway exec wrangler rollback --env production
   ```
3. Re-run the zero-credit smoke that matches the restored `MCP_AUTH_MODE`. See [deployment verification](../deployment.md#g-post-deployment-verification).
4. Confirm `/health` identity fields and Gateway `contractVersion` compatibility.

**Unsafe / ambiguous states:**
- Durable Object SQLite quota rows and Secrets Store values are **not** rolled back with Worker code.
- Do not introduce irreversible DO migrations in routine releases; if a migration already ran, code rollback may be unsafe — recover manually with operator review.
- Partial deploy (Gateway upgraded, MCP not) should either finish MCP deploy from the same SHA or roll both Workers back to the previous compatible pair.

> Never claim multi-Worker rollback is atomic.

## 9. Cloudflare Resources & Potential Cost Implications

- **Cloudflare Workers**: Request and CPU-time billing under Workers Free/Paid plans.
- **SQLite-backed Durable Objects (`QuotaCoordinator`)**: Billed per request, duration, and SQLite rows read/written/stored (bounded by 7-day alarm retention pruning).
- **Cloudflare Workers Rate Limiting**: Included with Workers plan limits; location-local counters.
- **Cloudflare Secrets Store**: Account-level secret storage and Worker bindings.
- **Cloudflare Workers Observability (Logs & Traces)**: Billed based on ingested log/trace volume; adjust `head_sampling_rate` in `wrangler.jsonc` for high-traffic deployments.
- **Upstream Provider APIs**: External paid provider usage (Exa, Firecrawl, SerpApi, TheirStack, etc.) is billed directly by each provider; configure conservative `dailyQuotaUnits` and `GATEWAY_PROVIDER_DAILY_QUOTAS_JSON` ceilings before production traffic.

## 10. Structured Worker logs and search diagnostics

Application logs from `apps/gateway` and `apps/mcp-worker` are structured objects written through Cloudflare Workers Logs. They are distinct from Cloudflare invocation logs, which the platform generates automatically and which this application does not redact.

`POROS_LOG_LEVEL` is optional. Production defaults to `info`. Local defaults to `debug` when `GATEWAY_ENV=local` or `MCP_ENV=local`. Unknown values fall back to `info` and are not echoed. Injected test sinks honor the same level, including `silent`. Search diagnostics use a dedicated sink when one is provided; otherwise they write to the default console. HTTP `logSink` callbacks keep the historical Gateway `(level, payloadString)` and MCP safe-object contracts and do not also write to console. No sampling-rate change is required for this first version.

Gateway keeps its own `requestId`. The MCP Worker mints the MCP `requestId` and forwards it as a validated correlation header. Gateway logs record that value as `correlationId` when the header is safe.

To investigate one remote search:

1. Find the MCP `requestId` from the client response header `X-Request-Id` or the MCP completion log.
2. In MCP Worker logs, read `search.completed` or `search.failed` for that `requestId`. Those events include `searchStatus`, duration, provider counts, returned counts, usage, and `resultLimited` / `responseLimited`.
3. Use the same MCP `requestId` as Gateway `correlationId` to list the per-provider Gateway execute logs.
4. If `executionId` is present, use it to join the search terminal event with `search.provider.completed` details.

HTTP 200 does not mean the search succeeded. A tool can return `searchStatus=partial` or `searchStatus=failed`, or `isError`, while the Streamable HTTP response is still 200. Complete searches are `info`. Partial searches caused only by expected budget or candidate limits stay `info`. Partial searches with timeout, invalid-response, rate-limit, unauthorized, unavailable, or repeated-cursor Provider outcomes are `warn`. Failed searches caused by execution failure are `error`. Normal Provider details stay at `debug` and are hidden at the production default.

Example: HTTP 200 search where one provider times out.

```json
{
  "level": "info",
  "event": "mcp.request.completed",
  "service": "poros-mcp",
  "version": "0.5.7",
  "environment": "production",
  "requestId": "mcp_req_7f3a21c0",
  "gatewayRequestId": "gw_auth_91bb02de",
  "transport": "service-binding",
  "status": 200,
  "durationMs": 10280
}
```

```json
{
  "level": "warn",
  "event": "search.completed",
  "service": "poros-mcp",
  "version": "0.5.7",
  "environment": "production",
  "requestId": "mcp_req_7f3a21c0",
  "gatewayRequestId": "gw_auth_91bb02de",
  "executionId": "exec_4c91aa10",
  "durationMs": 10140,
  "profile": "standard",
  "searchStatus": "partial",
  "providerCount": 3,
  "completedProviders": 2,
  "partialProviders": 0,
  "failedProviders": 1,
  "skippedProviders": 0,
  "retrieved": 18,
  "valid": 16,
  "unique": 12,
  "filteredOut": 4,
  "returned": 8,
  "upstreamRequests": 5,
  "retryCount": 1,
  "resultLimited": false,
  "responseLimited": false
}
```

```json
{
  "level": "warn",
  "event": "search.provider.completed",
  "service": "poros-mcp",
  "version": "0.5.7",
  "environment": "production",
  "requestId": "mcp_req_7f3a21c0",
  "executionId": "exec_4c91aa10",
  "provider": "jobspipe",
  "providerStatus": "failed",
  "stopReason": "timeout",
  "latencyMs": 10012,
  "timeoutMs": 10000,
  "attempts": 2,
  "retrieved": 0,
  "valid": 0,
  "requests": 2,
  "retries": 1
}
```

```json
{
  "level": "warn",
  "event": "gateway.execute.upstream_error",
  "service": "poros-gateway",
  "version": "0.5.7",
  "environment": "production",
  "requestId": "gw_exec_55aa9012",
  "correlationId": "mcp_req_7f3a21c0",
  "provider": "jobspipe",
  "operation": "search",
  "status": 504,
  "errorCode": "PROVIDER_TIMEOUT",
  "timeoutStage": "upstream_provider",
  "retryCount": 1,
  "durationMs": 10020
}
```

Application logs never include queries, preferences, resumes, filters, job content, credentials, cookies, Authorization headers, OAuth codes or tokens, request or response bodies, raw paths or URLs, error messages, stacks, causes, or error details. Allowed OAuth diagnostics remain the existing bounded category and reason fields. Provider diagnostics may include a bounded, deduplicated list of allowlisted error codes.
