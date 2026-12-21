import type { Metadata } from "next";

const siteConfig = {
  name: "Poros",
  title: "Poros — The open-source job search engine for AI agents",
  description:
    "Search multiple sources, merge duplicates, and rank jobs through one MCP server. MIT-licensed, self-hostable, and built for agent workflows.",
  keywords: [
    "poros",
    "job search",
    "mcp",
    "model context protocol",
    "ai agents",
    "open source",
    "multi-provider",
    "self-host",
  ],
  author: "zhyd1997",
  url: "https://github.com/zhyd1997/poros",
};

export const metadata: Metadata = {
  title: siteConfig.title,
  description: siteConfig.description,
  keywords: siteConfig.keywords,
  authors: [{ name: siteConfig.author }],
  robots: "index, follow",
  openGraph: {
    type: "website",
    title: siteConfig.title,
    description: siteConfig.description,
    siteName: siteConfig.name,
  },
  twitter: {
    card: "summary_large_image",
    title: siteConfig.title,
    description: siteConfig.description,
  },
};
