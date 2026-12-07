# Grok Bot & Grok Build Integration

**Verification Status**: **Conditional** — Grok Build (CLI/terminal agent) and Grok Bot both support portable `SKILL.md` skills and MCP/tool connections depending on runtime configuration, but hosted Grok Bot MCP/environment injection surfaces differ from Grok Build CLI and have not been live-verified in CI.

## Prerequisites

- Grok Build CLI or Grok Bot environment with skill and MCP (or shell CLI) support
- Scoped `POROS_GATEWAY_URL` and `POROS_GATEWAY_TOKEN`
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
- OAuth 2.1 remote MCP is deferred past v0.3.
