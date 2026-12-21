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

Build Poros MCP locally (`pnpm --filter poros-mcp... build`) and register the stdio binary (`node /absolute/path/to/poros/apps/mcp-local/bin/poros-mcp`) with runtime environment variables. Existing configs that still reference `apps/mcp/bin/poros-mcp` should use this path; the `poros-mcp` executable name is unchanged:

- `POROS_EXECUTION_MODE=gateway` (or `fixture` for offline synthetic testing)
- `POROS_GATEWAY_URL=https://gateway.example.com`
- `POROS_GATEWAY_TOKEN=<scoped-token>`

Consult your installed Grok Build / Grok Bot version's official MCP configuration documentation for the exact config file path and schema rather than relying on hardcoded vendor JSON keys.

### Option B — Remote Streamable HTTP MCP (Bearer Auth)

Where your Grok client supports remote Streamable HTTP MCP servers with custom `Authorization: Bearer <POROS_GATEWAY_TOKEN>` headers, point it at `https://mcp.example.com/mcp`.

For reliable Cloudflare Worker-to-Worker connectivity between `apps/mcp-worker` and `apps/gateway`, deploy `v0.3.3` with the recommended Cloudflare Service Binding (`MCP_GATEWAY_TRANSPORT=service-binding` + `GATEWAY -> poros-gateway-production`) or keep `"compatibility_flags": ["global_fetch_strictly_public"]` when using `MCP_GATEWAY_TRANSPORT=http`. Verify the remote endpoint with `pnpm smoke:mcp-production` before connecting Grok Bot (see [`remote-mcp.md`](remote-mcp.md)).

### Recommended v0.3.3 Compact, Bounded Search Request (Strict 48h Example)

External agents with constrained tool-output buffers or file-persistence limits should request `response: { projection: "compact", maxResponseBytes: 16384 }` (or `8192` / `32768`), keep batches small, and select only providers listed in `poros_list_providers` → `summary.selectableSearchProviders` (never `mock` in production):

```json
{
  "query": "Senior TypeScript Engineer",
  "providers": ["jobo", "jobspipe", "serpapi", "exa"],
  "filters": {
    "remote": true,
    "publishedFrom": "2026-12-05T12:00:00Z",
    "unknownPolicy": "strict"
  },
  "execution": {
    "maxResults": 12,
    "requestBudget": 1,
    "totalRequestBudget": 4,
    "retries": 1
  },
  "response": {
    "projection": "compact",
    "maxResponseBytes": 16384
  },
  "verification": {
    "enabled": true,
    "maxRequests": 3,
    "timeoutMs": 3000
  }
}
```

- **Why `compact` + `maxResponseBytes`**: strips bulky `excerpt`, `sources[].evidence`, and `contributions` while preserving stable `job.id`, hard eligibility fields, `publishedAt`, `publishedWindow`, `temporalStatus`, `listingAvailability`, `applicationUrl`, concise `sources`, `uncertainFields`, and `conflicts`. Guarantees valid UTF-8 JSON within the requested byte budget (never truncates raw JSON).
- **Partitioning over oversized calls**: split broad multi-region or multi-role searches into separate bounded batches (by geography, role family, or employment type) and deduplicate across batches by `job.id` or canonical URL instead of copying large raw JSON tool responses into files.
- **Provider timeouts & partial results**: Gateway `v0.3.3` grants `serpapi` a bounded per-provider ceiling (`20000` ms, default `18000` ms) while keeping fast providers at `8000`–`10000` ms. If `serpapi` still times out, `jobo`/`jobspipe`/`exa` results are preserved with `metadata.status: "partial"` and `stopReason: "timeout"`.

### Option C — Gateway CLI Fallback

In shell-capable Grok Build or Grok Bot environments:

```sh
POROS_EXECUTION_MODE=gateway pnpm poros providers list --format json
POROS_EXECUTION_MODE=gateway pnpm poros search "Rust Systems Engineer" \
  --providers exa,jobspipe --include-unknown --format json
```

## Result Interpretation & Security

- Inspect `schemaVersion`, `metadata.status`, `metadata.projection`, `metadata.resultLimit` vs `metadata.responseLimit`, `metadata.verification`, `metadata.providers[]`, `temporalStatus`, `listingAvailability`, `matchStatus`, `fieldStates`, and `errors[]`.
- Never expose `POROS_GATEWAY_TOKEN` in prompts, logs, or committed config files, and never fall back to Direct mode with raw upstream API keys.

## Known Platform Limitations

- Grok Bot and Grok Build are distinct products with different execution sandboxes and MCP auth surfaces; confirm whether your environment supports static Bearer headers on remote Streamable HTTP MCP before relying on Option B.
- Server-side response byte budgeting guarantees valid, bounded MCP tool responses on the wire, but cannot override client-side agent truncation limits in Grok Bot's own `write_to_file` or conversation buffer if an agent chooses a budget larger than its host limit; live end-to-end verification inside Grok Bot remains an operator-controlled check after deploying `v0.3.3`.
- OAuth 2.1 remote MCP shipped in v0.4.0. Grok Bot production evidence is still the v0.3.1 Bearer `initialize` result. A full Grok tool session and Grok OAuth are unverified.
