# Configuration reference

This page lists the settings the current Workers read. Names and requirements come from `apps/mcp-worker/src/config.ts`, `apps/mcp-worker/src/types.ts`, `apps/gateway/src/config.ts`, `apps/gateway/src/types.ts`, and the checked-in Wrangler files. Placeholder values in those files are not production credentials.

Checked-in `env.production` is the Bearer-safe template. A live OAuth deployment keeps its real issuer, audience, KV id, and secrets in the operator’s Wrangler config or Cloudflare secrets. Do not copy local placeholders into that environment.

## Wrangler environments do not inherit these settings

A named environment does not automatically receive top-level configuration. `wrangler deploy --dry-run --env production` for the MCP Worker warns that top-level `OAUTH_KV`, `OAUTH_STATE`, and `MCP_OAUTH_ISSUER` are not inherited. That warning is expected while production stays in Bearer mode.

Put every production value under `env.production` (or the operator override passed with `--config`):

- `vars`, including `MCP_OAUTH_ISSUER`, `MCP_DELEGATION_AUDIENCE`, and `MCP_DELEGATION_KID`
- `kv_namespaces`, including the `OAUTH_KV` binding
- `durable_objects`, including `OAUTH_STATE`
- `migrations` (the checked-in production MCP environment sets `"migrations": []`)
- `services`, `ratelimits`, and `secrets_store_secrets`, which this repository restates under `env.production` rather than relying on inheritance

`compatibility_flags` for the MCP Worker is set once at the top of `apps/mcp-worker/wrangler.jsonc` (`global_fetch_strictly_public`). Do not remove it when editing the production block.

## Where the paired OAuth settings live

These names are not one shared Wrangler variable. Each Worker has its own copy, and the values must match.

| Concern          | MCP Worker                                            | Gateway                                                      | Must match                                                          |
| ---------------- | ----------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------- |
| Issuer           | `MCP_OAUTH_ISSUER` in `env.production.vars`           | `GATEWAY_DELEGATION_ISSUER` in Gateway vars                  | Exact canonical origin, no trailing slash                           |
| Audience         | `MCP_DELEGATION_AUDIENCE` in `env.production.vars`    | `GATEWAY_DELEGATION_AUDIENCE` in Gateway vars                | Exact Gateway audience string                                       |
| Signing key id   | `MCP_DELEGATION_KID` in `env.production.vars`         | A key of that id inside the `GATEWAY_DELEGATION_KEYS` secret | The id names a public P-256 JWK that has no private `d`             |
| Principal policy | Not present. The MCP Worker never loads this document | `GATEWAY_PRINCIPALS_JSON` Worker secret                      | Consent and Bearer auth both resolve principals only on the Gateway |

`OAUTH_KV` is the MCP Worker KV binding. It is not a Gateway binding.

## Field reference

Required means the current process fails closed without it. “OAuth” means required only when `MCP_AUTH_MODE` is `oauth` or `hybrid`. Sensitive means the value is a credential, a private key, or a policy document that must not be committed.

| Field                                  | Component  | Type            | Required                         | Description                                                                                                                                | Sensitive                                               |
| -------------------------------------- | ---------- | --------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `MCP_AUTH_MODE`                        | MCP Worker | var             | No. Default `bearer`             | `bearer`, `oauth`, or `hybrid`. Omitted means Bearer                                                                                       | No                                                      |
| `MCP_OAUTH_ISSUER`                     | MCP Worker | var             | OAuth                            | Canonical origin of the MCP resource. `https` in production. Loopback `http` only when `MCP_ENV=local`                                     | No                                                      |
| `MCP_DELEGATION_AUDIENCE`              | MCP Worker | var             | OAuth                            | Audience claim on each Gateway delegation. Max 256 characters                                                                              | No                                                      |
| `MCP_DELEGATION_KID`                   | MCP Worker | var             | OAuth                            | Key id, 1–48 characters from `[A-Za-z0-9_-]`. Example `v1`                                                                                 | No                                                      |
| `MCP_DELEGATION_PRIVATE_JWK`           | MCP Worker | secret          | OAuth                            | Private P-256 JWK (`kty=EC`, `crv=P-256`, `x`, `y`, `d`)                                                                                   | Yes                                                     |
| `MCP_LEGACY_TOKEN_DIGESTS`             | MCP Worker | secret          | Hybrid only                      | Comma-separated lowercase SHA-256 digests of Bearer tokens still accepted at MCP. Digests only, never raw tokens                           | Yes                                                     |
| `MCP_OAUTH_ACCESS_TTL`                 | MCP Worker | var             | No                               | Access-token lifetime in seconds. Default 900, minimum 60, maximum 3600                                                                    | No                                                      |
| `MCP_OAUTH_REFRESH_TTL`                | MCP Worker | var             | No                               | Refresh-token lifetime in seconds. Default and maximum 2592000, minimum 60                                                                 | No                                                      |
| `OAUTH_KV`                             | MCP Worker | KV binding      | OAuth                            | Registrations, encrypted grants, codes, and token records used by the OAuth library                                                        | No (binding). Contents are sensitive                    |
| `OAUTH_STATE`                          | MCP Worker | Durable Object  | OAuth                            | SQLite class `OAuthState`, instance name `oauth-v1`, migration tag `oauth-v1`                                                              | No (binding)                                            |
| `MCP_ENV`                              | MCP Worker | var             | No. Default `production`         | `local` or anything else, which is treated as `production`                                                                                 | No                                                      |
| `MCP_GATEWAY_TRANSPORT`                | MCP Worker | var             | No. Default `http`               | `http` or `service-binding`                                                                                                                | No                                                      |
| `MCP_GATEWAY_URL`                      | MCP Worker | var             | HTTP transport                   | Gateway base URL. HTTPS, or loopback HTTP in local dev. Optional when using a Service Binding, and still validated if set                  | No                                                      |
| `MCP_GATEWAY_ALLOW_INSECURE_LOCAL`     | MCP Worker | var             | No                               | `true` allows loopback HTTP only when `MCP_ENV=local` and transport is `http`                                                              | No                                                      |
| `GATEWAY`                              | MCP Worker | service binding | Service Binding transport        | `{ "binding": "GATEWAY", "service": "poros-gateway-production" }` in production                                                            | No                                                      |
| `MCP_ALLOWED_ORIGINS`                  | MCP Worker | var             | No                               | Comma-separated browser origins. Empty allows requests that omit `Origin`. A present `Origin` must match, except same-origin OAuth consent | No                                                      |
| `MCP_MAX_REQUEST_BODY_BYTES`           | MCP Worker | var             | No. Default 65536                | Integer from 1024 to 1048576                                                                                                               | No                                                      |
| `MCP_MAX_RESPONSE_BODY_BYTES`          | MCP Worker | var             | No. Default 2097152              | Integer from 4096 to 8388608                                                                                                               | No                                                      |
| `MCP_REQUEST_DEADLINE_MS`              | MCP Worker | var             | No. Default 30000                | Integer from 100 to 60000                                                                                                                  | No                                                      |
| `RL_MCP_PREAUTH`                       | MCP Worker | rate limit      | Yes, except `/health`            | Missing binding fails closed with HTTP 500. Checked-in production template is 300 per 60 seconds, namespace `4001`                         | No                                                      |
| `RL_MCP_UNAUTHENTICATED`               | MCP Worker | rate limit      | Yes, except `/health`            | Unauthenticated and OAuth-route limit. Template is 30 per 60 seconds, namespace `4002`                                                     | No                                                      |
| `RL_MCP_PRINCIPAL`                     | MCP Worker | rate limit      | Yes, for authenticated traffic   | Per-principal burst limit. Template is 60 per 60 seconds, namespace `4003`                                                                 | No                                                      |
| `POROS_VERSION`                        | MCP Worker | var             | No                               | Reported application version on `/health` (`version` and `appVersion`). Read from the deployed Wrangler `vars`. If unset, the Worker uses the compiled fallback kept in sync with that package’s `package.json`. Keep this value aligned with the application release you intend to run. Wrangler `--tag` does not set it. | No                                                      |
| `POROS_GIT_SHA`                        | MCP Worker | var             | No                               | Optional build identity                                                                                                                    | No                                                      |
| `POROS_BUILD_ID`                       | MCP Worker | var             | No                               | Optional build identity                                                                                                                    | No                                                      |
| `POROS_SERVICE`                        | MCP Worker | var             | No                               | Service name. Template uses `poros-mcp`                                                                                                    | No                                                      |
| `POROS_LOG_LEVEL`                      | MCP Worker | var             | No                               | Optional structured log level: `debug`, `info`, `warn`, `error`, or `silent`. Unknown values fall back to `info`. Omitted: `debug` when `MCP_ENV=local`, otherwise `info`. Injected sinks honor the same level. | No                                                      |
| `CF_VERSION_METADATA`                  | MCP Worker | binding         | No                               | Cloudflare version metadata                                                                                                                | No                                                      |
| `GATEWAY_PRINCIPALS_JSON`              | Gateway    | secret          | Yes, for authenticated routes    | Principal policy. Schema version 1. Store SHA-256 digests, never raw tokens                                                                | Yes                                                     |
| `GATEWAY_DELEGATION_KEYS`              | Gateway    | secret          | OAuth delegation                 | JSON object of key id to public P-256 JWK. Entries that contain `d` are rejected                                                           | Yes (treat as a secret even though the keys are public) |
| `GATEWAY_DELEGATION_ISSUER`            | Gateway    | var             | OAuth delegation                 | Must equal `MCP_OAUTH_ISSUER`                                                                                                              | No                                                      |
| `GATEWAY_DELEGATION_AUDIENCE`          | Gateway    | var             | OAuth delegation                 | Must equal `MCP_DELEGATION_AUDIENCE`                                                                                                       | No                                                      |
| `GATEWAY_ENV`                          | Gateway    | var             | No. Default `local`              | `local`, `staging`, `production`, or `test`. Any other value is treated as `production`                                                    | No                                                      |
| `GATEWAY_ENABLE_MOCK_PROVIDER`         | Gateway    | var             | No                               | `true` enables `mock` outside production. Production forces it off                                                                         | No                                                      |
| `GATEWAY_MAX_TIMEOUT_MS`               | Gateway    | var             | No                               | Default upstream timeout ceiling. Checked-in value `10000`                                                                                 | No                                                      |
| `GATEWAY_PROVIDER_TIMEOUTS_JSON`       | Gateway    | var             | No                               | Per-provider timeout overrides. Checked-in example gives `serpapi` 20000 ms. Ceiling is 25000 ms                                           | No                                                      |
| `GATEWAY_DEFAULT_PROVIDER_DAILY_QUOTA` | Gateway    | var             | No. Default 5000                 | Daily quota units when a provider has no override                                                                                          | No                                                      |
| `GATEWAY_PROVIDER_DAILY_QUOTAS_JSON`   | Gateway    | var             | No                               | Per-provider daily quota map                                                                                                               | No                                                      |
| `GATEWAY_OPERATION_QUOTA_UNITS_JSON`   | Gateway    | var             | No                               | Default `{"search":1,"expand":2}`                                                                                                          | No                                                      |
| `GATEWAY_LLM_POLICY_JSON`              | Gateway    | var             | No                               | Opt-in OpenAI-compatible expansion policy. Omitted or `enabled: false` disables expansion                                                  | No                                                      |
| `QUOTA_COORDINATOR`                    | Gateway    | Durable Object  | Yes                              | SQLite class `QuotaCoordinator`, migration tag `v1`                                                                                        | No                                                      |
| `RL_PREAUTH`                           | Gateway    | rate limit      | Yes                              | 300 per 60 seconds. Production namespace `2005`                                                                                            | No                                                      |
| `RL_UNAUTHENTICATED`                   | Gateway    | rate limit      | Yes                              | 30 per 60 seconds. Production namespace `2001`                                                                                             | No                                                      |
| `RL_PRINCIPAL_STANDARD`                | Gateway    | rate limit      | Yes                              | 60 per 60 seconds. Production namespace `2002`                                                                                             | No                                                      |
| `RL_PRINCIPAL_EXPENSIVE`               | Gateway    | rate limit      | Yes                              | 20 per 60 seconds. Production namespace `2003`                                                                                             | No                                                      |
| `RL_PRINCIPAL_RESTRICTED`              | Gateway    | rate limit      | Yes                              | 15 per 60 seconds. Production namespace `2004`                                                                                             | No                                                      |
| `SECRET_EXA_API_KEY`                   | Gateway    | Secrets Store   | When `exa` is used               | Secret name `POROS_EXA_API_KEY`                                                                                                            | Yes                                                     |
| `SECRET_FIRECRAWL_API_KEY`             | Gateway    | Secrets Store   | When `firecrawl` is used         | Secret name `POROS_FIRECRAWL_API_KEY`                                                                                                      | Yes                                                     |
| `SECRET_HEADCOUNTLABS_API_KEY`         | Gateway    | Secrets Store   | When `headcount-labs` is used    | Secret name `POROS_HEADCOUNTLABS_API_KEY`                                                                                                  | Yes                                                     |
| `SECRET_JOBO_API_KEY`                  | Gateway    | Secrets Store   | When `jobo` is used              | Secret name `POROS_JOBO_API_KEY`                                                                                                           | Yes                                                     |
| `SECRET_JOBPOSTINGS_API_KEY`           | Gateway    | Secrets Store   | When `jobpostings` is used       | Secret name `POROS_JOBPOSTINGS_API_KEY`                                                                                                    | Yes                                                     |
| `SECRET_JOBSPIPE_API_KEY`              | Gateway    | Secrets Store   | When `jobspipe` is used          | Secret name `POROS_JOBSPIPE_API_KEY`                                                                                                       | Yes                                                     |
| `SECRET_SERPAPI_API_KEY`               | Gateway    | Secrets Store   | When `serpapi` is used           | Secret name `POROS_SERPAPI_API_KEY`                                                                                                        | Yes                                                     |
| `SECRET_THEIRSTACK_API_KEY`            | Gateway    | Secrets Store   | When `theirstack` is used        | Secret name `POROS_THEIRSTACK_API_KEY`                                                                                                     | Yes                                                     |
| `SECRET_OPENAI_API_KEY`                | Gateway    | Secrets Store   | Only if LLM expansion is enabled | Secret name `POROS_OPENAI_API_KEY`                                                                                                         | Yes                                                     |
| `POROS_VERSION`                        | Gateway    | var             | No                               | Reported application version on `/health` and `/v1/capabilities` (`appVersion`). Read from the deployed Wrangler `vars`. If unset, the Worker uses the compiled fallback kept in sync with that package’s `package.json`. Keep this value aligned with the application release you intend to run. Wrangler `--tag` does not set it. Independent of Gateway `contractVersion`. | No                                                      |
| `POROS_GIT_SHA`                        | Gateway    | var             | No                               | Optional build identity                                                                                                                    | No                                                      |
| `POROS_BUILD_ID`                       | Gateway    | var             | No                               | Optional build identity                                                                                                                    | No                                                      |
| `POROS_SERVICE`                        | Gateway    | var             | No                               | Service name. Template uses `poros-gateway`                                                                                                | No                                                      |
| `POROS_LOG_LEVEL`                      | Gateway    | var             | No                               | Optional structured log level: `debug`, `info`, `warn`, `error`, or `silent`. Unknown values fall back to `info`. Omitted: `debug` when `GATEWAY_ENV=local`, otherwise `info`. Injected sinks honor the same level. | No                                                      |
| `CF_VERSION_METADATA`                  | Gateway    | binding         | No                               | Cloudflare version metadata                                                                                                                | No                                                      |

Local CLI and stdio MCP read process environment variables instead of these Worker bindings: `POROS_EXECUTION_MODE`, `POROS_GATEWAY_URL`, `POROS_GATEWAY_TOKEN`, `POROS_GATEWAY_ALLOW_INSECURE_LOCAL`, and upstream keys such as `EXA_API_KEY` in Direct mode. Those process variables are not Worker configuration.

`greenhouse` has no Secrets Store binding. `mock` has none and is disabled when `GATEWAY_ENV=production`.

## Commands that read this configuration

Run from the repository root:

```sh
pnpm --filter @workspace/gateway exec wrangler deploy --dry-run --env production
pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production
pnpm --filter @workspace/gateway token:generate
pnpm --filter @workspace/gateway exec wrangler secret put GATEWAY_PRINCIPALS_JSON --env production
pnpm --filter @workspace/mcp-worker exec wrangler kv namespace create OAUTH_KV --env production
```

Those dry-run commands read the checked-in Wrangler files. If production uses operator overrides, pass the same `--config` for dry-run and deploy. See [deployment](deployment.md#b-routine-redeployment-after-source-updates).

`token:generate` prints a new token once. Store only `tokenSha256` in `GATEWAY_PRINCIPALS_JSON`.

Operator-managed production overrides, when present, live at `apps/gateway/wrangler.production.local.jsonc` and `apps/mcp-worker/wrangler.production.local.jsonc`. Those files are gitignored and are not part of a fresh checkout. Pass them with `--config`. See [deployment](deployment.md).

Related procedures: [deployment](deployment.md), [Gateway operations](gateway/operations.md), [OAuth rollout](oauth.md), [troubleshooting](troubleshooting.md).

## Per-search options

No Worker settings are required for [JobsPipe constraints or optional Exa discovery and enrichment](search-quality.md). Set these under `providerOptions.<id>` in MCP or `providers.<id>.options` in CLI configuration. Neither Exa feature runs by default. The local evaluation script alone reads `POROS_ALLOW_PAID_EVAL`.
