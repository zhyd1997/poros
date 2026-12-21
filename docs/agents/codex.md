# OpenAI Codex Integration

**Verification Status**: **Protocol-compatible (unverified)** — uses documented OpenAI Codex CLI MCP (`~/.codex/config.toml`), `SKILL.md` skills, and shell CLI execution; live Codex runtime testing is not run in offline CI. Remote OAuth exists on the server in v0.4.0 and has not been verified inside Codex. [Choose a method](remote-mcp.md#choose-an-authentication-method).

## Prerequisites

- OpenAI Codex CLI installed
- Node.js `>=22.21.1` and pnpm `12.26.0` (for stdio MCP or CLI fallback)
- A deployed Poros Trusted Provider Gateway (`POROS_GATEWAY_URL`) and scoped principal token (`POROS_GATEWAY_TOKEN`)

## Installation & Bootstrap

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-mcp... build
pnpm --filter poros-cli... build
```

## Agent Skill Discovery

Install the portable `skills/poros/` directory (containing `SKILL.md` and `references/`) in your Codex skills path (or project skill directory configured in Codex) so Codex loads the skill's name/description upfront and reads full instructions on demand.

## MCP Configuration

### Local Stdio MCP (`~/.codex/config.toml`)

Configure a stdio MCP server pointing to `apps/mcp-local/bin/poros-mcp` and inject environment variables from your shell session rather than hardcoding secrets in tracked files. Existing configs that still reference `apps/mcp/bin/poros-mcp` should be updated to this path; the `poros-mcp` executable name is unchanged.

```toml
[mcp_servers.poros]
command = "node"
args = ["/absolute/path/to/poros/apps/mcp-local/bin/poros-mcp"]

[mcp_servers.poros.env]
POROS_EXECUTION_MODE = "gateway"
POROS_GATEWAY_URL = "https://gateway.example.com"
# Supply POROS_GATEWAY_TOKEN via your environment or secret store rather than committing tokens.
```

For offline fixture testing without a Gateway, set `POROS_EXECUTION_MODE = "fixture"`.

### Remote Streamable HTTP MCP

When connecting Codex to `apps/mcp-worker` over Streamable HTTP (`https://mcp.example.com/mcp`), configure Bearer header authentication (`Authorization: Bearer <POROS_GATEWAY_TOKEN>`) using Codex's bearer token environment-variable setting (`bearer_token_env_var = "POROS_GATEWAY_TOKEN"` when supported by your Codex CLI version).

## CLI Fallback

In Codex sandboxes where MCP is disabled or network access is routed via shell commands:

```sh
POROS_EXECUTION_MODE=gateway pnpm poros providers list --format json
POROS_EXECUTION_MODE=gateway pnpm poros search "Backend Engineer Go" \
  --providers exa,jobspipe --remote --include-unknown --format json
```

## Example Search Invocation & Result Interpretation

Follow `skills/poros/SKILL.md`:
1. `poros_list_providers` (zero credits)
2. `poros_validate_request` (zero credits; inspect `validationScope` and `planSummary`)
3. `poros_search` (preserve `opportunities`, `matchStatus`, `fieldStates`, `metadata.status`, `scopes[]`, and `errors[]`)

## Known Platform Limitations

- Codex cloud/sandbox environments may restrict outbound network access unless your Gateway hostname is allowlisted in the sandbox policy.
- Poros v0.3 requires Bearer token auth; OAuth flows are deferred.
