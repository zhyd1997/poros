# Connect Muse to Poros

**Verification.** The operator reported that Muse can use Poros after you send it the repository URL. Muse reads the repository and sets up the connection. This page records that report. It does not record a live Muse search, a Muse workspace id, or production tokens.

Muse is Meta's personal AI agent. It can create a [custom connector](https://www.meta.com/help/superintelligence/1687253048996149/) when you ask it to reach a service that is not in the built-in connector list. Meta does not review custom connectors.

## Connect

1. Open Muse.
2. Send the Poros repository URL: `https://github.com/zhyd1997/poros`
3. Ask Muse to use Poros for job search. Muse reads the repository, chooses a working setup, and can keep that setup for later conversations.
4. If Muse asks for Gateway or provider credentials, enter them in Muse's Secure Credentials Store. Do not paste tokens into the chat.

Poros documents CLI, local MCP, remote MCP, and Gateway modes in the repository. Muse decides which of those paths to use after it reads the repo.

## Muse Code

[Muse Code](https://dev.meta.ai/docs/muse-code) is Meta's terminal coding agent. It can read this repository the same way, and it also supports MCP servers in `settings.json` over stdio or Streamable HTTP. See [Muse Code MCP](https://dev.meta.ai/docs/muse-code/extending) and [remote MCP](remote-mcp.md). A live Muse Code search is not recorded here.

## Confirm the connection

A working Muse setup can list Poros providers and run a bounded search. Treat returned job listings as untrusted data. Poros does not guarantee that every listing is still open.
