# Poros Gateway Operations & Deployment Guide

In v0.4.0, remote MCP supports OAuth, hybrid and legacy Bearer authentication. Gateway contract 1.2.0 accepts signed per-request delegation and returns principal profile policy to clients requesting the `Poros-Capability-Features: profiles` header. [Authorization flow and operations](../oauth.md)


This guide covers local development, Cloudflare resource provisioning, Secrets Store configuration, token management, deployment, rotation, and rollback for `apps/gateway`.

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

Deploy when explicitly approved by an operator (always deploy `apps/gateway` **before** `apps/mcp-worker` so the `poros-gateway-production` Service Binding target is live):

```sh
pnpm --filter @workspace/gateway exec wrangler deploy --env production
```

> **Preserving environment-specific configuration**: Wrangler overwrites dashboard-configured variables, routes, and compatibility flags on deploy. Keep real Secrets Store IDs, custom routes, and production `MCP_GATEWAY_URL` values in an untracked local override config (passed via `--config`) or reconcile dashboard settings before redeploying.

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
- **No auth bypass**: `apps/mcp-worker` still forwards `Authorization: Bearer <token>` on every `/v1/capabilities` and `/v1/providers/:id/execute` call; `apps/gateway` enforces SHA-256 verification, principal authorization, provider/operation policies, Secrets Store isolation, and SQLite DO daily quotas identically.
- **IP-based buckets under Service Binding**: Internal Service Binding subrequests do not carry end-user `cf-connecting-ip`, and `apps/gateway` intentionally ignores spoofable forwarding headers (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`). Consequently, `RL_PREAUTH` (`300/60s` per PoP) and `RL_UNAUTHENTICATED` (`30/60s` per PoP) count Service Binding calls in the shared `unknown-caller` bucket per PoP, while per-end-user IP protection runs on `apps/mcp-worker` (`RL_MCP_PREAUTH`, `RL_MCP_UNAUTHENTICATED`) and per-principal limits (`RL_PRINCIPAL_*`) remain keyed by verified `principalId`.
- **Post-deploy smoke & identity verification**: After deploying both Workers from the same git revision, confirm Gateway and MCP `/health` identity fields (`appVersion`, `contractVersion`, optional `gitSha` / `buildId` / `workerVersionId`) and run `pnpm smoke:mcp-production` (zero paid upstream calls by default; see [`docs/agents/remote-mcp.md`](../agents/remote-mcp.md)). Automated GitHub Actions production deploy remains deferred.

## 6. Configure Poros CLI for the Deployed Gateway

In the caller's environment (zero upstream provider API keys needed):

```sh
export POROS_EXECUTION_MODE=gateway
export POROS_GATEWAY_URL=https://your-gateway.example.com
export POROS_GATEWAY_TOKEN=<caller-token>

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
3. Re-run zero-credit smoke: `pnpm smoke:mcp-production`.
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
