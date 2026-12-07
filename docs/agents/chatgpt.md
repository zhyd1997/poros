# ChatGPT, ChatGPT Work, & OpenAI MCP Connectors

**Verification Status**:
- **ChatGPT / ChatGPT Work Custom Remote MCP Connectors (UI)**: **Unsupported in v0.3** (blocked on OAuth 2.1 authorization).
- **OpenAI API / Responses API Remote MCP Tool (`authorization` Bearer header)**: **Conditional / Protocol-compatible (unverified)**.

## Why ChatGPT UI Custom MCP Connectors Are Deferred in v0.3

Per official OpenAI documentation for connecting custom remote MCP servers in ChatGPT:

1. **OAuth 2.1 Requirement**: Authenticated custom MCP connectors in ChatGPT require OAuth 2.1 (with Protected Resource Metadata, authorization/token endpoints, and refresh tokens) and **do not** support arbitrary static `Authorization: Bearer` headers configured by hand.
2. **No Unauthenticated Paid Search**: Poros will **never** disable authentication or allow public unauthenticated access to `apps/mcp-worker` to work around this limitation.
3. **Deep Research / Company Knowledge Compatibility**: ChatGPT deep research connectors additionally require specific `search` and `fetch` tool shapes, whereas Poros v0.3 exposes the deterministic domain tools (`poros_search`, `poros_list_providers`, `poros_validate_request`, `poros_get_capabilities`).

Accordingly, Poros v0.3 does **not** claim compatibility with ChatGPT / ChatGPT Work custom remote MCP connectors until OAuth 2.1 support is implemented behind `apps/mcp-worker`'s `McpRequestAuthenticator` seam and verified end-to-end.

## Conditional Alternative — OpenAI API MCP Tool (Bearer Auth)

When invoking Poros's remote Streamable HTTP MCP Worker (`https://mcp.example.com/mcp`) programmatically via the OpenAI API's remote MCP tool (which supports passing a server URL and `authorization` Bearer token header):

- **Endpoint**: `https://mcp.example.com/mcp`
- **Transport**: Stateless Streamable HTTP (`POST /mcp`)
- **Authentication**: `Authorization: Bearer <POROS_GATEWAY_TOKEN>` (scoped principal token; zero upstream provider API keys)
- **Tools**: `poros_get_capabilities`, `poros_list_providers`, `poros_validate_request`, `poros_search`

This path has not been live-tested against OpenAI's hosted API in offline CI, though the Streamable HTTP protocol contract is verified offline using the official `@modelcontextprotocol/client`.

## Deferred Roadmap for Full ChatGPT / ChatGPT Work Support

To enable native authenticated ChatGPT / ChatGPT Work MCP connectors in a future release:

1. Integrate an OAuth 2.1 / OIDC identity provider (or Cloudflare Access / external IdP — not a custom homegrown user DB) issuing short-lived JWTs.
2. Serve RFC 9728 OAuth Protected Resource Metadata (`/.well-known/oauth-protected-resource`) from `apps/mcp-worker`.
3. Implement an OAuth JWT `McpRequestAuthenticator` in `apps/mcp-worker/src/auth.ts` mapping verified OAuth subjects/scopes to Gateway principal identities or short-lived workload tokens.
4. Optionally add a thin `search`/`fetch` compatibility projection if ChatGPT Deep Research support is desired.
