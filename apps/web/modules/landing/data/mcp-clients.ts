export type McpClientId =
  | "chatgpt"
  | "claude"
  | "grok-bot"
  | "grok-build"
  | "muse"
  | "gemini";

export type CompatibilityLevel =
  | "verified"
  | "protocol-compatible"
  | "conditional"
  | "unverified";

export type McpClient = {
  id: McpClientId;
  name: string;
  transport: string;
  auth: string;
  setupGuideUrl: string;
  compatibility: CompatibilityLevel;
  compatibilityNote: string;
};

export const exampleSearchQuery = "Find remote React jobs in UTC+8.";

export const exampleSearchResults = [
  {
    title: "Frontend Engineer",
    company: "Forma",
    location: "APAC",
    href: "#",
    illustrative: true,
  },
  {
    title: "Product Engineer",
    company: "Orbit",
    location: "Remote",
    href: "#",
    illustrative: true,
  },
] as const;

export const mcpClients: readonly McpClient[] = [
  {
    id: "chatgpt",
    name: "ChatGPT",
    transport: "Remote MCP",
    auth: "OAuth 2.1",
    setupGuideUrl:
      "https://github.com/zhyd1997/poros/blob/main/docs/agents/chatgpt.md",
    compatibility: "verified",
    compatibilityNote:
      "Operator-reported production OAuth connection and one real search, December 11, 2026.",
  },
  {
    id: "claude",
    name: "Claude",
    transport: "CLI / stdio or remote Bearer",
    auth: "Bearer (documented)",
    setupGuideUrl:
      "https://github.com/zhyd1997/poros/blob/main/docs/agents/claude-code.md",
    compatibility: "protocol-compatible",
    compatibilityNote:
      "Protocol-compatible through documented CLI/stdio and remote Bearer configurations; live verification pending.",
  },
  {
    id: "grok-bot",
    name: "Grok Bot",
    transport: "Remote MCP",
    auth: "Bearer",
    setupGuideUrl:
      "https://github.com/zhyd1997/poros/blob/main/docs/agents/grok-bot.md",
    compatibility: "conditional",
    compatibilityNote:
      "Conditional compatibility with verified production Bearer initialization only.",
  },
  {
    id: "grok-build",
    name: "Grok Build",
    transport: "CLI / stdio",
    auth: "Local configuration",
    setupGuideUrl:
      "https://github.com/zhyd1997/poros/blob/main/docs/agents/grok-bot.md",
    compatibility: "conditional",
    compatibilityNote:
      "Conditional CLI/stdio configuration with no independently verified end-to-end workflow.",
  },
  {
    id: "muse",
    name: "Muse",
    transport: "Not specified",
    auth: "Not specified",
    setupGuideUrl:
      "https://github.com/zhyd1997/poros/blob/main/docs/agents/README.md",
    compatibility: "unverified",
    compatibilityNote:
      "Unverified, with no assumed transport, authentication method, or product identity.",
  },
  {
    id: "gemini",
    name: "Gemini",
    transport: "Remote MCP",
    auth: "OAuth",
    setupGuideUrl:
      "https://github.com/zhyd1997/poros/blob/main/docs/agents/google-antigravity.md",
    compatibility: "verified",
    compatibilityNote:
      "Operator-reported OAuth refresh and subsequent authenticated requests, December 19, 2026; search unverified.",
  },
] as const;

export const defaultClientId: McpClientId = "chatgpt";

export const compatibilityComparison: readonly {
  clientId: McpClientId;
  summary: string;
}[] = mcpClients.map((client) => ({
  clientId: client.id,
  summary: client.compatibilityNote,
}));
