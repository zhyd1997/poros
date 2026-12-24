# Deployment and upgrade guide

This is the operational entry point for self-hosted Gateway and remote MCP. Provisioning, principal documents, and OAuth consent internals stay in [Gateway operations](gateway/operations.md), [configuration](configuration.md), and [OAuth](oauth.md).

The repository currently versions application packages together. Read the live value from root [`package.json`](../package.json). Do not treat a Wrangler `--tag` as the runtime application version.

Automated production deploy is not implemented. An operator runs every production command.

## Component responsibilities

| Component | Role |
| --- | --- |
| Gateway (`apps/gateway`, Worker `poros-gateway-production`) | Principal policy, Bearer and delegation checks, rate limits, daily quotas, Secrets Store, provider execution |
| MCP Worker (`apps/mcp-worker`, Worker `poros-mcp-worker-production`) | Public Streamable HTTP `/mcp`. Bearer, OAuth, or hybrid. Holds no upstream API keys and no `GATEWAY_PRINCIPALS_JSON` |
| CLI and local MCP | Optional. Direct or Gateway searches on an operator or agent machine. Not deployed as these Workers |

Deploy the Gateway first so the MCP Service Binding target exists. Deploy both Workers from the same git revision. A partial deploy is not atomic.

## What to rebuild

Workspace packages are bundled into the Worker that imports them. Derive impact from `package.json` dependencies:

| Change | Rebuild | Redeploy |
| --- | --- | --- |
| Documentation or repository skills only | None | None |
| CLI only (`apps/cli`) | `pnpm --filter poros-cli... build` | None |
| Local MCP only (`apps/mcp-local`) | `pnpm --filter poros-mcp... build` | None |
| Gateway app only (`apps/gateway`) | Gateway dry-run / deploy bundle | Gateway |
| MCP Worker app only (`apps/mcp-worker`) | MCP Worker dry-run / deploy bundle | MCP Worker |
| `@workspace/core`, `@workspace/providers`, `@workspace/llm`, or `@workspace/gateway-contracts` | CLI, local MCP, Gateway, MCP Worker | Gateway, then MCP Worker |
| `@workspace/gateway-client`, `@workspace/agent-runtime`, or `@workspace/mcp-server` | CLI and/or local MCP as applicable; MCP Worker | MCP Worker. Gateway does not import these packages |
| Authentication or storage configuration | None unless code also changed | The Worker whose vars, secrets, KV, or Durable Objects changed |
| Web app (`apps/web`) | Web workspace | Separate from Gateway and MCP. The web app is not on the search path |

`@workspace/gateway-client` is a Gateway **client**. The Gateway Worker does not depend on it.

## Configuration stores

Keep these distinct:

| Store | Examples | Notes |
| --- | --- | --- |
| Cloudflare Worker secrets | `GATEWAY_PRINCIPALS_JSON`, `GATEWAY_DELEGATION_KEYS`, `MCP_DELEGATION_PRIVATE_JWK`, `MCP_LEGACY_TOKEN_DIGESTS` | Upload with `wrangler secret put`. Never commit |
| Cloudflare Secrets Store | `POROS_EXA_API_KEY` and the other `POROS_*_API_KEY` names | Bound into the Gateway as `SECRET_*`. Rotation does not require a code deploy |
| Wrangler `vars` | `POROS_VERSION`, `MCP_AUTH_MODE`, issuer, audience, timeouts | Live in the Wrangler config that is actually deployed |
| Gateway principal configuration | The JSON document inside `GATEWAY_PRINCIPALS_JSON` | SHA-256 digests only |
| OAuth KV and Durable Objects | `OAUTH_KV`, `OAUTH_STATE` | MCP Worker only. Required for `oauth` and `hybrid` |

Named Wrangler environments do **not** inherit top-level `vars`, KV namespaces, or Durable Object bindings. Repeat production values under `env.production` or in the operator override passed with `--config`.

## Operator production overrides

Existing deployments often keep real routes, issuers, and Secrets Store IDs in untracked files:

- `apps/gateway/wrangler.production.local.jsonc`
- `apps/mcp-worker/wrangler.production.local.jsonc`

Those files are gitignored. A fresh checkout does not contain them. Pass the file with `--config` when it is the source of truth. Do not deploy the checked-in Bearer template over a live OAuth configuration.

Before a release, confirm the override still contains the intended `POROS_VERSION`, issuer, audience, bindings, and `MCP_AUTH_MODE`. Wrangler `--tag` and `--message` label the Cloudflare Worker version. Runtime `/health` `appVersion` and `version` come from `POROS_VERSION`, or from the compiled fallback when that var is unset. Keep those values aligned with the application release you intend to run. Do not add `--var POROS_VERSION=...` when the production config already sets the correct value.

## Install and build

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @workspace/gateway... build
pnpm --filter "@workspace/mcp-worker^..." build
```

`pnpm --filter poros-cli... build` is enough for local CLI use. Remote MCP production also needs the Worker dependency graphs above.

## A. First-time Cloudflare deployment

1. Create Secrets Store entries and principal tokens. Follow [Gateway operations](gateway/operations.md).
2. Copy checked-in Wrangler files to operator overrides if you need real IDs or routes. Keep placeholders in git.
3. Dry-run, then deploy the Gateway, then the MCP Worker. Use the checked-in production environment only when it matches the intended Bearer template.
4. Verify health and run the smoke checks in section G.

Checked-in production MCP stays Bearer-safe until OAuth bindings are added under `env.production`.

## B. Routine redeployment after source updates

Routine source updates do not by themselves require recreating KV namespaces, Durable Objects, Secrets Store entries, principal tokens, or OAuth grants.

1. Install and build the affected workspaces.
2. Dry-run with the same configuration you will deploy.
3. Deploy Gateway if Gateway or shared Gateway packages changed.
4. Deploy MCP Worker if MCP Worker or its shared packages changed.
5. Confirm `/health` identity and run the matching smoke check in section G.

Use one workflow for both dry-run and deploy. Do not dry-run an operator override and then deploy the checked-in template.

### Existing production deployments that use operator overrides

Use this workflow when `apps/gateway/wrangler.production.local.jsonc` and `apps/mcp-worker/wrangler.production.local.jsonc` hold the live issuer, auth mode, routes, Secrets Store IDs, or OAuth bindings. `--config` is resolved from the workspace package directory.

```sh
pnpm --filter @workspace/gateway exec wrangler deploy \
  --dry-run \
  --env production \
  --config wrangler.production.local.jsonc

pnpm --filter @workspace/mcp-worker exec wrangler deploy \
  --dry-run \
  --env production \
  --config wrangler.production.local.jsonc

pnpm --filter @workspace/gateway exec wrangler deploy \
  --env production \
  --config wrangler.production.local.jsonc

pnpm --filter @workspace/mcp-worker exec wrangler deploy \
  --env production \
  --config wrangler.production.local.jsonc
```

Do not redeploy an existing OAuth or hybrid host with the checked-in Bearer-safe template. That template omits production OAuth bindings and can replace the live auth mode.

### Deployments that intentionally use the checked-in Wrangler files

Use this workflow only when the checked-in `env.production` blocks are the intended production configuration. The repository MCP production template is Bearer-safe and omits OAuth bindings.

```sh
pnpm --filter @workspace/gateway exec wrangler deploy --dry-run --env production
pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production
pnpm --filter @workspace/gateway exec wrangler deploy --env production
pnpm --filter @workspace/mcp-worker exec wrangler deploy --env production
```

## C. Versioned production releases

From the repository root, read the application version and write a short description. This documentation does not publish a release.

```sh
VERSION=$(node -p "require('./package.json').version")
DESCRIPTION="Describe the changes in this release"
```

Dry-run first with the same configuration you will deploy. Then, for operator-managed overrides:

```sh
pnpm --filter @workspace/gateway exec wrangler deploy \
  --env production \
  --config wrangler.production.local.jsonc \
  --tag "v${VERSION}" \
  --message "Release v${VERSION} - ${DESCRIPTION}"

pnpm --filter @workspace/mcp-worker exec wrangler deploy \
  --env production \
  --config wrangler.production.local.jsonc \
  --tag "v${VERSION}" \
  --message "Release v${VERSION} - ${DESCRIPTION}"
```

If the checked-in Wrangler files are the intended production configuration, omit `--config` and keep `--env production`.

Installed Wrangler accepts `--tag` and `--message`. Those flags annotate the Cloudflare deployment. They do not rewrite `POROS_VERSION`. After deploy, `GET /health` should report the application version from the deployed config. Do not add `--var POROS_VERSION=...` when that config already sets the intended value.

## D. Updating Gateway principals

Edit the principal document, keep only `tokenSha256` values, and upload it to the **Gateway**:

```sh
pnpm --filter @workspace/gateway token:generate
pnpm --filter @workspace/gateway exec wrangler secret put GATEWAY_PRINCIPALS_JSON --env production
```

No Worker code deploy is required for a secret-only principal change. Hybrid MCP also needs the matching digest in `MCP_LEGACY_TOKEN_DIGESTS` when that token is sent to `/mcp`. Details: [Gateway operations](gateway/operations.md).

## E. Rotating upstream provider credentials

Update the Secrets Store secret. The Gateway resolves secrets per request, so new calls pick up the new value without a redeploy. Recreate a binding only when the store ID or secret name changes, then redeploy the Gateway. See [Gateway operations](gateway/operations.md#7-rotate-credentials--revoke-access).

## F. Enabling or updating OAuth

Follow [OAuth manual rollout](oauth.md#manual-rollout). In short: put issuer, audience, and public keys on the Gateway; deploy Gateway; provision `OAUTH_KV` and `OAUTH_STATE` on the MCP Worker; upload the private JWK; set `MCP_AUTH_MODE`; deploy MCP. Named-environment inheritance warnings are expected until those production bindings exist.

## G. Post-deployment verification

Public health needs no token:

```sh
curl -sS "https://gateway.example.com/health"
curl -sS "https://mcp.example.com/health"
```

Gateway health includes `status`, `apiVersion` (`v1`), `service`, and optional `appVersion`, `contractVersion`, `gitSha`, `buildId`, `workerVersionId`. MCP health includes `status`, `service`, `version` (from `POROS_VERSION` or the compiled fallback), and the same optional identity fields. `contractVersion` is the Gateway wire contract (`1.2.0` in this tree). It is not the application version and not Cloudflare `workerVersionId`.

This section is the authoritative smoke selection reference.

| `MCP_AUTH_MODE` | Unauthenticated discovery | Authenticated tool discovery | Paid search |
| --- | --- | --- | --- |
| `bearer` or unset | Included in `pnpm smoke:mcp-production` | Same Bearer smoke, using `POROS_GATEWAY_TOKEN` | Off by default. `POROS_SMOKE_ENABLE_REAL_SEARCH=true` plus `POROS_SMOKE_SEARCH_PROVIDER` runs one bounded search |
| `oauth` | `pnpm --filter @workspace/mcp-worker smoke:oauth` with `POROS_MCP_URL` | Optional `POROS_OAUTH_ACCESS_TOKEN` on the same OAuth smoke. Still no search | Not performed by `smoke:oauth` |
| `hybrid` | Run OAuth discovery, then Bearer smoke | OAuth access token and/or a legacy principal token whose digest is listed | Same as Bearer: paid search stays opt-in |

Bearer smoke requires `POROS_GATEWAY_URL`, `POROS_MCP_URL`, and `POROS_GATEWAY_TOKEN`. It sends the Gateway principal token to `/mcp`. It does **not** succeed against an OAuth-only deployment, because that mode rejects the principal token as an MCP access token.

OAuth discovery requires `POROS_MCP_URL` as HTTPS `<origin>/mcp`. Without `POROS_OAUTH_ACCESS_TOKEN`, the script checks the 401 challenge and metadata only.

Optional Bearer smoke variables: `POROS_SMOKE_TIMEOUT_MS`, `POROS_SMOKE_SEARCH_QUERY`, `POROS_SMOKE_ALLOW_INSECURE_LOCAL` for loopback HTTP.

## H. Rollback and recovery

Rollback is not atomic across the two Workers. List deployments, roll the MCP Worker back first, then the Gateway, then re-run the smoke that matches the restored `MCP_AUTH_MODE` in section G. Durable Object data and Secrets Store values do not roll back with code. Full procedure: [Gateway operations](gateway/operations.md#8-roll-back-a-failed-deployment) and [OAuth rotation and rollback](oauth.md#rotation-and-rollback).

## Related documents

- [Configuration reference](configuration.md)
- [Gateway HTTP API](gateway/api.md)
- [Remote MCP](agents/remote-mcp.md)
- [Troubleshooting](troubleshooting.md)
- [Security](security.md)
