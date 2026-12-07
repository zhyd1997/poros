# Remote Streamable HTTP MCP Clients (`apps/mcp-worker`)

**Verification Status**: **Verified (offline)** against `@modelcontextprotocol/client` (`2025`-era and `2026-07-28` protocol negotiation) and a local Wrangler Gateway Worker (`pnpm --filter @workspace/mcp-worker test` and `test:e2e`). Production Cloudflare deployment is intentionally operator-controlled and not performed in CI.

## Architecture & Security Model

`apps/mcp-worker` is a dedicated, stateless Cloudflare Worker (Hono + `@modelcontextprotocol/server@2.4.0` `createMcpHandler`) kept strictly separate from the Trusted Provider Gateway (`apps/gateway`):

- **Stateless**: Zero Durable Objects or server-side sessions (`POST /mcp` only; `GET`/`DELETE /mcp` return `405 Method Not Allowed`).
- **Zero upstream credentials**: `apps/mcp-worker` holds no upstream API keys, no Secrets Store bindings, and no `GATEWAY_PRINCIPALS_JSON`.
- **Per-request Bearer verification**: Every `/mcp` request requires `Authorization: Bearer <POROS_GATEWAY_TOKEN>`, validated once per HTTP request against the Trusted Gateway's read-only `GET /v1/capabilities` (zero upstream credits, zero cross-request caching, immediate revocation/expiry enforcement). Verified capabilities are reused within that single request so `poros_list_providers`, `poros_validate_request`, and `poros_search` do not trigger redundant `/v1/capabilities` calls.
- **Origin header defense**: Requests without an `Origin` header (standard non-browser MCP clients) are permitted. Requests with an `Origin` header are checked strictly against `MCP_ALLOWED_ORIGINS` and rejected with `403` if not allowlisted.
- **Full-lifecycle deadline & cancellation**: A single non-resetting host deadline (`MCP_REQUEST_DEADLINE_MS`, default `30000` ms) governs authentication, rate limiting, request body reading, MCP handler execution, Core/Gateway searches, response body consumption, and exact-once `mcpHandler.close()` cleanup. Caller disconnection returns `408 REQUEST_CANCELLED` (Core `stopReason: "cancelled"`), while host deadline expiration returns `504 REQUEST_TIMEOUT` (Core `stopReason: "deadline"`), without resetting across stages or cancelling unrelated concurrent requests. Dispatched upstream requests remain accounted in `metadata.usage.requests`.
- **Bounded streaming, buffering trade-off, & secret-leak guard**: Request bodies (default `64 KiB`, `413`) and MCP response streams (default `2 MiB`) are read incrementally with UTF-8 byte counting, strict `Content-Length` checks (never trusted alone), immediate reader cancellation, and sliding tail-overlap secret detection across chunk boundaries. **Buffering trade-off**: `apps/mcp-worker` consumes and verifies the complete bounded MCP response (up to `MCP_MAX_RESPONSE_BODY_BYTES`) before transmitting headers/body rather than performing true incremental wire streaming. This preserves exact JSON and SSE (`text/event-stream`) protocol framing, clean `202`/`204` empty responses, stale `Content-Length` removal, deterministic HTTP `500 RESPONSE_TOO_LARGE` / `500 INTERNAL_ERROR` (secret block) errors, and zero risk of leaking partial SSE frames prior to redaction checks.
- **Fail-closed rate limits & sanitized logging**: Edge rate limits (`RL_MCP_PREAUTH`, `RL_MCP_UNAUTHENTICATED`, `RL_MCP_PRINCIPAL`) trust only `cf-connecting-ip` (ignoring spoofable forwarding headers) and fail closed (`500` missing binding, `503` throwing binding). Gateway `429` responses preserve `Retry-After` and are not miscounted against unauthenticated buckets. Note that each authenticated `/mcp` POST consumes one principal rate-limit token on Gateway `/v1/capabilities` (relevant for `restricted` tier principals at `15/60s`). Structured logs emit bounded fixed route labels (`"/health"`, `"/mcp"`, `"unknown"`) and never log raw request paths, query strings, or credentials.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Liveness probe (`{ status: "ok", service: "poros-mcp", version: "0.3.1" }`). |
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
