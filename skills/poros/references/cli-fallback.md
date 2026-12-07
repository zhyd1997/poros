# CLI Fallback Workflow (When MCP Is Unavailable)

If MCP tools are unavailable in the current agent environment, and shell execution is available with Poros CLI installed, use Gateway mode with JSON output so structured contracts remain identical to MCP.

## Environment Prerequisites

Ensure the runtime environment provides (never echo or log `POROS_GATEWAY_TOKEN`):

- `POROS_EXECUTION_MODE=gateway`
- `POROS_GATEWAY_URL=https://gateway.example.com`
- `POROS_GATEWAY_TOKEN=<scoped-principal-token>`

Never switch to `--execution-mode direct` or ask the user for upstream provider API keys to bypass a missing or rejected Gateway token.

## Commands

1. **Discover authorized providers (zero upstream credits)**:
   ```sh
   poros providers list --execution-mode gateway --format json
   ```

2. **Validate a JSON config file offline**:
   ```sh
   poros config validate --execution-mode gateway --config search.json --format json
   ```

3. **Execute a search (structured JSON on stdout, diagnostics on stderr)**:
   ```sh
   poros search --execution-mode gateway --config search.json --format json
   ```
   Or with CLI flags for simple searches:
   ```sh
   poros search "Full-Stack Engineer" --execution-mode gateway --providers exa,jobspipe --remote --include-unknown --limit 15 --format json
   ```

## Exit Codes

| Exit Code | Meaning | Action |
| --- | --- | --- |
| `0` | Complete search (including 0 matches) | Parse stdout JSON and present results (if `metadata.responseLimit?.limited` is present, report omitted count and do not rerun blindly). |
| `2` | Invalid arguments, provider selection, or Gateway config | Fix config or request; do not retry blindly. |
| `3` | Partial search (budget/scope skip or partial provider failure) | Parse stdout JSON, present retained opportunities, and report skipped/failed providers from `metadata.providers` and `errors`. |
| `4` | Search failed (auth, quota, or all providers failed) | Inspect sanitized error/diagnostics; report cause clearly without printing secrets or retrying quota exhaustion blindly. |
| `130` | Cancelled (`SIGINT`) | Stop cleanly; note that `metadata.usage.requests` reflects any upstream requests dispatched before cancellation. |
