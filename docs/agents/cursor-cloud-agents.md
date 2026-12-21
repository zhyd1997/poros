# Cursor & Cursor Cloud Agents Integration

**Verification Status**: **Conditional** — Cursor IDE supports standard `SKILL.md` skills and local/remote MCP; Cursor Cloud Agents support repository skills and shell CLI execution, while MCP server injection inside Cloud Agent launch environments has documented platform-specific limitations and has not been live-verified in CI.

## Prerequisites

- Node.js `>=22.21.1` and pnpm `12.26.0` in the local or Cloud Agent container environment
- Scoped `POROS_GATEWAY_URL` and `POROS_GATEWAY_TOKEN` injected via Cursor environment/secret settings (never committed to git)

## Installation & Bootstrap

In your local checkout or Cloud Agent setup script:

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
pnpm --filter poros-mcp... build
```

## Agent Skill Discovery

Place `skills/poros/` in Cursor's skill discovery path:

- Repository-scoped: `.cursor/skills/poros/SKILL.md` (with `references/`)
- User-global: `~/.cursor/skills/poros/SKILL.md`

## Configuration

### Cursor IDE — MCP (Stdio or Streamable HTTP)

In Cursor's MCP configuration (`.cursor/mcp.json` or user MCP settings). Existing configs that still point at `apps/mcp/bin/poros-mcp` should use `apps/mcp-local/bin/poros-mcp`; the `poros-mcp` executable name is unchanged:

```json
{
  "mcpServers": {
    "poros": {
      "command": "node",
      "args": ["/absolute/path/to/poros/apps/mcp-local/bin/poros-mcp"],
      "env": {
        "POROS_EXECUTION_MODE": "gateway",
        "POROS_GATEWAY_URL": "https://gateway.example.com",
        "POROS_GATEWAY_TOKEN": "${env:POROS_GATEWAY_TOKEN}"
      }
    }
  }
}
```

Or connect to the remote Streamable HTTP Worker (`https://mcp.example.com/mcp`) with header `Authorization: Bearer <POROS_GATEWAY_TOKEN>` (deploy `apps/mcp-worker` with Service Binding or `global_fetch_strictly_public`; see [`remote-mcp.md`](remote-mcp.md)). OAuth is available on that Worker and has not been verified inside Cursor.

### Cursor Cloud Agents — CLI Fallback (Recommended Until Cloud MCP Is Verified)

Because Cloud Agent sandboxes may not expose local IDE MCP configurations automatically, configure `POROS_EXECUTION_MODE=gateway`, `POROS_GATEWAY_URL`, and `POROS_GATEWAY_TOKEN` as Cloud Agent environment secrets and let the agent follow [`skills/poros/references/cli-fallback.md`](../../skills/poros/references/cli-fallback.md). The public HTTPS Gateway interface (`apps/gateway`) remains active alongside `apps/mcp-worker`'s Service Binding so CLI and Cloud Agent callers continue connecting directly over HTTPS:

```sh
pnpm poros providers list --execution-mode gateway --format json
pnpm poros search --execution-mode gateway --config search.json --format json
```

## Example Search Invocation & Result Interpretation

Use `poros_list_providers` → `poros_validate_request` → `poros_search` (with `response: { projection: "compact", maxResponseBytes: 16384 }` recommended for constrained context budgets) or CLI `--format json`, inspecting `schemaVersion`, `metadata.status`, `metadata.projection`, `metadata.resultLimit` vs `metadata.responseLimit`, `metadata.providers[].scopes`, `temporalStatus`, `listingAvailability`, `matchStatus`, `fieldStates`, and `errors`. Partition broad searches by geography, role, or employment type and deduplicate across batches by `job.id` or canonical URL.

## Known Platform Limitations

- Cursor Cloud Agents run in remote containers where IDE-only MCP servers may be unavailable; CLI Gateway mode is the reliable fallback.
- Neither Cursor IDE nor Cursor Cloud Agent integration has been live-verified in CI or production.
- Ensure the Cloud Agent egress policy permits HTTPS access to your Trusted Provider Gateway origin (`POROS_GATEWAY_URL`).
- OAuth on the remote MCP Worker is implemented in v0.4.0. Cursor IDE and Cursor Cloud have no recorded OAuth session against Poros, so keep using a Gateway Bearer token or the CLI until you verify one. See [remote-mcp.md](remote-mcp.md#choose-an-authentication-method).
