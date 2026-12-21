# Claude Code Integration

**Verification Status**: **Protocol-compatible (unverified)** — uses documented Claude Code MCP (`stdio` and Streamable HTTP with Bearer `--header`), `SKILL.md`, and CLI invocation; live Claude Code runtime testing is not run in offline CI. Remote OAuth exists on the server in v0.4.0 and has not been verified inside Claude. Bearer remains the documented Claude path. [Choose a method](remote-mcp.md#choose-an-authentication-method).

## Prerequisites

- Node.js `>=22.21.1` and pnpm `12.26.0` (for local stdio MCP or CLI)
- A deployed Poros Trusted Provider Gateway (`POROS_GATEWAY_URL`) and a scoped principal token (`POROS_GATEWAY_TOKEN`)
- Optional: a deployed Poros Remote MCP Worker URL (`https://mcp.example.com/mcp`) for remote HTTP transport

## Installation & Bootstrap (Local Checkout)

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-mcp... build
pnpm --filter poros-cli... build
```

## Agent Skill Discovery

Copy or symlink `skills/poros/` into Claude Code's project or user skill directory:

- Project scope: `.claude/skills/poros/SKILL.md` (with `references/`)
- User scope: `~/.claude/skills/poros/SKILL.md`

## MCP Configuration

### Option A — Local Stdio MCP (Recommended for Local Repositories)

Add to `.mcp.json` (using environment variable expansion rather than hardcoding secrets). Existing configs that still point at `apps/mcp/bin/poros-mcp` should use `apps/mcp-local/bin/poros-mcp`; the `poros-mcp` executable name is unchanged:

```json
{
  "mcpServers": {
    "poros": {
      "command": "node",
      "args": ["/absolute/path/to/poros/apps/mcp-local/bin/poros-mcp"],
      "env": {
        "POROS_EXECUTION_MODE": "gateway",
        "POROS_GATEWAY_URL": "${POROS_GATEWAY_URL}",
        "POROS_GATEWAY_TOKEN": "${POROS_GATEWAY_TOKEN}"
      }
    }
  }
}
```

For offline local development without a Gateway, set `"POROS_EXECUTION_MODE": "fixture"` (enables only the synthetic `mock` provider).

### Option B — Remote Streamable HTTP MCP (Bearer Auth)

Per Claude Code's documented HTTP MCP CLI:

```sh
claude mcp add --transport http poros https://mcp.example.com/mcp \
  --header "Authorization: Bearer ${POROS_GATEWAY_TOKEN}"
```

## Environment-Variable Injection & Authentication

- Supply `POROS_GATEWAY_URL` and `POROS_GATEWAY_TOKEN` in the shell environment before launching Claude Code (never commit tokens to `.mcp.json` or `poros.json`).
- Upstream provider keys are never required in Claude Code's environment.

## CLI Fallback

When MCP is disabled, Claude Code can invoke Poros CLI directly in Gateway mode:

```sh
POROS_EXECUTION_MODE=gateway pnpm poros search "Senior TypeScript Engineer" \
  --providers exa,jobspipe --remote --include-unknown --format json
```

## Example Search Invocation

1. Call `poros_list_providers` to inspect principal-authorized providers.
2. Call `poros_validate_request` with the candidate payload (zero upstream credits).
3. Call `poros_search`:
   ```json
   {
     "query": "Senior Full-Stack Engineer TypeScript",
     "providers": ["exa", "jobspipe"],
     "filters": { "remote": true, "unknownPolicy": "include" },
     "preferences": { "skills": ["TypeScript", "React", "Node.js"] },
     "providerOptions": {
       "exa": { "scopeStrategy": "per-scope", "scopes": ["ats", "career-sites"] }
     },
     "execution": {
       "maxResults": 15,
       "providerBudgets": { "exa": 2, "jobspipe": 2 },
       "totalRequestBudget": 4
     }
   }
   ```

## Interpreting Structured Results

- Read `structuredContent` (full `SearchResult` with `schemaVersion: 1`) rather than relying only on the bounded text summary.
- Check `metadata.status` (`complete` | `partial` | `failed`), `metadata.providers[]` (`stopReason`, `scopes[]`), and `errors[]`.
- Preserve `matchStatus`, `uncertainFields`, `fieldStates`, and `sources[].evidence`.

## Known Platform Limitations

- Remote HTTP MCP requires a static Bearer header in v0.3; OAuth interactive login flows for Claude Code HTTP MCP are deferred to a future release.
- Local stdio requires Node.js `>=22.21.1` on the host running Claude Code.
