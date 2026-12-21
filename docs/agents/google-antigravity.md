# Google Antigravity Integration

**Verification Status**: **Protocol-compatible (unverified)** — uses documented Google Antigravity `SKILL.md` skills, stdio MCP configuration, and shell CLI fallback; live Antigravity UI integration is not run in offline CI.

## Prerequisites

- Google Antigravity with workspace or local tool execution access
- Node.js `>=22.21.1` and pnpm `12.26.0`
- Scoped `POROS_GATEWAY_URL` and `POROS_GATEWAY_TOKEN` (never upstream provider API keys)

## Installation & Bootstrap

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-mcp... build
pnpm --filter poros-cli... build
```

## Agent Skill Discovery

Install the portable `skills/poros/` directory (containing `SKILL.md` and `references/`) into your Antigravity skills directory so Antigravity discovers its YAML frontmatter metadata and loads full instructions on demand when job search requests arise.

## Configuration

### Local Stdio MCP (`mcp_config.json`)

Configure the Poros stdio MCP server in Antigravity's MCP configuration file. Existing configs that still point at `apps/mcp/bin/poros-mcp` should use `apps/mcp-local/bin/poros-mcp`; the `poros-mcp` executable name is unchanged:

```json
{
  "mcpServers": {
    "poros": {
      "command": "node",
      "args": ["/absolute/path/to/poros/apps/mcp-local/bin/poros-mcp"],
      "env": {
        "POROS_EXECUTION_MODE": "gateway",
        "POROS_GATEWAY_URL": "https://gateway.example.com",
        "POROS_GATEWAY_TOKEN": "${POROS_GATEWAY_TOKEN}"
      }
    }
  }
}
```

For offline local testing without a Gateway, set `"POROS_EXECUTION_MODE": "fixture"`.

### CLI Fallback (Remote Agent Sandbox)

In remote Antigravity sandboxes where shell execution is available and outbound access to your Gateway origin is permitted, invoke Poros CLI directly in Gateway mode:

```sh
POROS_EXECUTION_MODE=gateway pnpm poros providers list --format json
POROS_EXECUTION_MODE=gateway pnpm poros search "Platform Engineer" \
  --providers exa,jobspipe --remote --include-unknown --format json
```

## Authentication & Example Invocation

- Inject `POROS_GATEWAY_TOKEN` via Antigravity's secure secret/environment management rather than pasting tokens in chat or committing them to repo files.
- Follow `skills/poros/SKILL.md`: `poros_list_providers` → `poros_validate_request` → `poros_search`.
- Present results preserving `matchStatus`, `uncertainFields`, `fieldStates`, `metadata.status`, `scopes[]`, and `errors[]`.

## Known Platform Limitations

- Remote agent sandboxes restrict outbound network access to allowed hosts; ensure your Gateway hostname is explicitly permitted if calling a deployed Gateway.
- OAuth 2.1 on the remote MCP Worker is implemented in v0.4.0. Google Antigravity has no recorded Poros OAuth session. Use Bearer or the CLI, and treat OAuth in this product as unverified.
