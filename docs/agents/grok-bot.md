# Grok Bot & Grok Build Integration

**Verification Status**: **Conditional** —
- **Verified (production initialization, v0.3.1)**: During production integration testing with Grok Bot, `POST /mcp` `initialize` initially returned `503 GATEWAY_UNAVAILABLE` until Cloudflare's `global_fetch_strictly_public` compatibility flag was enabled on `apps/mcp-worker`, after which `initialize` returned HTTP 200 with a valid SSE JSON-RPC response (`protocolVersion: "2025-06-18"`).
- **Unverified**: Full end-to-end Grok Bot multi-tool workflows, Grok Bot hosted environment injection, and live paid upstream provider searches have **not** been verified in CI. Grok Build CLI vs hosted Grok Bot MCP surfaces remain platform-dependent.

## Prerequisites

- Grok Build CLI or Grok Bot environment with skill and MCP (or shell CLI) support
- Scoped `POROS_GATEWAY_URL` and `POROS_GATEWAY_TOKEN` (and deployed `apps/mcp-worker` URL for Option B)
- Node.js `>=22.21.1` and pnpm `12.26.0` (for local stdio MCP or CLI fallback)

## Agent Skill Discovery

Copy or link `skills/poros/` into the documented Grok skill discovery path:

- Project scope: `.grok/skills/poros/SKILL.md` (with `references/`)
- User scope: `~/.grok/skills/poros/SKILL.md`

(Grok Build also discovers skills under `.agents/skills/` and `.claude/skills/`.)

## Configuration Options

### Option A — Stdio MCP (Local / Grok Build CLI)

Build Poros MCP locally (`pnpm --filter poros-mcp... build`) and register the stdio binary (`node /absolute/path/to/poros/apps/mcp/bin/poros-mcp`) with runtime environment variables:

- `POROS_EXECUTION_MODE=gateway` (or `fixture` for offline synthetic testing)
- `POROS_GATEWAY_URL=https://gateway.example.com`
- `POROS_GATEWAY_TOKEN=<scoped-token>`

Consult your installed Grok Build / Grok Bot version's official MCP configuration documentation for the exact config file path and schema rather than relying on hardcoded vendor JSON keys.

### Option B — Remote Streamable HTTP MCP (Bearer Auth)

Where your Grok client supports remote Streamable HTTP MCP servers with custom `Authorization: Bearer <POROS_GATEWAY_TOKEN>` headers, point it at `https://mcp.example.com/mcp`.

For reliable Cloudflare Worker-to-Worker connectivity between `apps/mcp-worker` and `apps/gateway`, deploy `v0.3.2` with the recommended Cloudflare Service Binding (`MCP_GATEWAY_TRANSPORT=service-binding` + `GATEWAY -> poros-gateway-production`) or keep `"compatibility_flags": ["global_fetch_strictly_public"]` when using `MCP_GATEWAY_TRANSPORT=http`. Verify the remote endpoint with `pnpm smoke:mcp-production` before connecting Grok Bot (see [`remote-mcp.md`](remote-mcp.md)).

### Option C — Gateway CLI Fallback

In shell-capable Grok Build or Grok Bot environments:

```sh
POROS_EXECUTION_MODE=gateway pnpm poros providers list --format json
POROS_EXECUTION_MODE=gateway pnpm poros search "Rust Systems Engineer" \
  --providers exa,jobspipe --include-unknown --format json
```

## Result Interpretation & Security

- Inspect `schemaVersion`, `metadata.status`, `metadata.providers[].scopes`, `matchStatus`, `fieldStates`, and `errors[]`.
- Never expose `POROS_GATEWAY_TOKEN` in prompts, logs, or committed config files, and never fall back to Direct mode with raw upstream API keys.

## Known Platform Limitations

- Grok Bot and Grok Build are distinct products with different execution sandboxes and MCP auth surfaces; confirm whether your environment supports static Bearer headers on remote Streamable HTTP MCP before relying on Option B.
- Only remote MCP `initialize` (HTTP 200 SSE) was verified in production on `v0.3.1`; full Grok Bot tool execution and real upstream searches remain unverified until explicitly tested by an operator.
- OAuth 2.1 remote MCP is deferred past v0.3.
