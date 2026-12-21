type Client = {
  name: string;
  icon: string | null;
  transport: string;
  auth: string;
  evidence: string;
  guide: "chatgpt" | "claude" | "grok" | "muse" | "oauth" | null;
  examples: readonly [string, string][];
};

export const clients = [
  {
    name: "ChatGPT",
    icon: "openai.svg",
    transport: "Remote MCP",
    auth: "OAuth 2.1",
    guide: "chatgpt",
    evidence:
      "The operator reported a production OAuth connection and one real search on December 11, 2026.",
    examples: [
      ["Frontend Engineer", "Forma · APAC"],
      ["Product Engineer", "Orbit · Remote"],
    ],
  },
  {
    name: "Claude",
    icon: "claude-color.svg",
    transport: "stdio or HTTP",
    auth: "Bearer (HTTP)",
    guide: "claude",
    evidence:
      "Protocol-compatible through the documented CLI configuration. Live search and OAuth remain unverified.",
    examples: [
      ["Forma · Frontend Engineer", "APAC hours"],
      ["Orbit · Product Engineer", "Check overlap"],
    ],
  },
  {
    name: "Grok Bot",
    icon: "grokbot.svg",
    transport: "Remote MCP",
    auth: "Bearer",
    guide: "grok",
    evidence:
      "Conditional. Production initialization succeeded on v0.3.1. Search and OAuth remain unverified.",
    examples: [
      ["Start with Forma", "Remote in APAC"],
      ["Also check Orbit", "Hours unclear"],
    ],
  },
  {
    name: "Grok Build",
    icon: "grok-build.svg",
    transport: "Local stdio",
    auth: "Local config",
    guide: "grok",
    evidence:
      "Conditional on CLI support. The local setup is documented, with no verified end-to-end search.",
    examples: [
      ["01 / Frontend Engineer", "Forma · React"],
      ["02 / Product Engineer", "Orbit · React"],
    ],
  },
  {
    name: "Muse",
    icon: "muse-color.svg",
    transport: "Repo URL",
    auth: "Custom connector",
    guide: "muse",
    evidence:
      "The operator reported that sending Muse the Poros repository URL is enough for Muse to set up the connection. A live Muse search is not recorded here.",
    examples: [
      ["Forma", "Frontend · APAC"],
      ["Orbit", "Product · Remote"],
    ],
  },
  {
    name: "Gemini",
    icon: "gemini-color.svg",
    transport: "Remote MCP",
    auth: "OAuth 2.1",
    guide: "oauth",
    evidence:
      "The operator reported an OAuth refresh and authenticated requests on December 19, 2026. Search remains unverified.",
    examples: [
      ["APAC schedule", "Forma · Frontend"],
      ["Confirm UTC+8 overlap", "Orbit · Product"],
    ],
  },
] as const satisfies readonly Client[];

type ProviderGroup = {
  category: string;
  providers: readonly [name: string, icon: string, url: string][];
};

export const groups = [
  {
    category: "Web search",
    providers: [
      ["Firecrawl", "firecrawl-color.svg", "https://www.firecrawl.dev/"],
      ["Exa", "exa-color.svg", "https://exa.ai/"],
      ["SerpApi", "serpapi.svg", "https://serpapi.com/"],
    ],
  },
  {
    category: "Job APIs",
    providers: [
      ["Headcount Labs", "headcount.svg", "https://headcountlabs.com/"],
      ["Jobo", "jobo.svg", "https://jobo.world/"],
      ["JobPostings", "jobpostings.svg", "https://jobpostingsapi.com/"],
      ["JobsPipe", "jobspipe.svg", "https://jobspipe.dev/"],
      ["TheirStack", "theirstack.png", "https://theirstack.com/en"],
    ],
  },
  {
    category: "Job boards",
    providers: [
      ["Greenhouse", "greenhouse.svg", "https://www.greenhouse.com/"],
    ],
  },
] as const satisfies readonly ProviderGroup[];
