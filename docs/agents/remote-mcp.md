# Remote Streamable HTTP MCP Clients (`apps/mcp-worker`)

**Verification Status**: **Verified (offline)** against `@modelcontextprotocol/client` (`2025`-era and `2026-07-28` protocol negotiation) and a local Wrangler Gateway Worker (`pnpm --filter @workspace/mcp-worker test` and `test:e2e`). Production Cloudflare deployment is intentionally operator-controlled and not performed in CI.

## Architecture & Security Model

`apps/mcp-worker` is a dedicated, stateless Cloudflare Worker (Hono + `@modelcontextprotocol/server@2.4.0` `createMcpHandler`) kept strictly separate from the Trusted Provider Gateway (`apps/gateway`):

- **Stateless**: Zero Durable Objects or server-side sessions (`POST /mcp` only; `GET`/`DELETE /mcp` return `405 Method Not Allowed`).
- **Zero upstream credentials**: `apps/mcp-worker` holds no upstream API keys, no Secrets Store bindings, and no `GATEWAY_PRINCIPALS_JSON`.
- **Per-request Bearer verification**: Every `/mcp` request requires `Authorization: Bearer <POROS_GATEWAY_TOKEN>`, validated against the Trusted Gateway's read-only `GET /v1/capabilities` (zero upstream credits, zero cross-request caching, immediate revocation/expiry enforcement).
- **Origin header defense**: Requests without an `Origin` header (standard non-browser MCP clients) are permitted. Requests with an `Origin` header are checked strictly against `MCP_ALLOWED_ORIGINS` and rejected with `403` if not allowlisted.
- **Bounded & fail-closed**: Request bodies capped at 64 KiB (`413`), responses capped at 2 MiB, secret-leak guard scans outgoing payloads for the caller's Bearer token, and fail-closed edge rate limits (`RL_MCP_PREAUTH`, `RL_MCP_UNAUTHENTICATED`, `RL_MCP_PRINCIPAL`) return `500`/`503` if misconfigured or unavailable.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Liveness probe (`{ status: "ok", service: "poros-mcp", version: "0.3.0" }`). |
| `POST` | `/mcp` | Bearer | Stateless Streamable HTTP MCP endpoint serving `2026-07-28` and `2025`-era clients. |
| `GET` / `DELETE` | `/mcp` | Bearer | Returns `405 Method Not Allowed` (`Allow: POST`). |

## Local Development

1. Start the local Trusted Gateway Worker (`apps/gateway`) on `http://127.0.0.1:8787` (see [`docs/gateway/operations.md`](../gateway/operations.md)).
2. Copy `apps/mcp-worker/.dev.vars.example` to `apps/mcp-worker/.dev.vars` (never commit `.dev.vars`).
3. Build workspace dependencies and start the MCP Worker:
   ```sh
   pnpm --filter poros-mcp... build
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

## Production Deployment Prerequisites (Operator-Controlled)

1. Deploy `apps/gateway` first and confirm its HTTPS origin (e.g. `https://gateway.yourdomain.com`).
2. Copy `apps/mcp-worker/wrangler.example.jsonc` or configure `[env.production]` in `wrangler.jsonc`:
   - Set `MCP_ENV = "production"`
   - Set `MCP_GATEWAY_URL` to your production HTTPS Gateway origin (`MCP_GATEWAY_ALLOW_INSECURE_LOCAL` must remain `"false"`)
   - Set `MCP_ALLOWED_ORIGINS` only if browser-based MCP clients need access; leave empty to reject all browser origins
   - Provision rate-limit namespaces (`RL_MCP_PREAUTH`, `RL_MCP_UNAUTHENTICATED`, `RL_MCP_PRINCIPAL`)
3. Validate with `pnpm --filter @workspace/mcp-worker exec wrangler deploy --dry-run --env production --outdir dist`.
4. Deploy with `wrangler deploy --env production` and verify `/health`, rejected unauthenticated `POST /mcp` (`401`), and `poros_list_providers` with a scoped principal token.
