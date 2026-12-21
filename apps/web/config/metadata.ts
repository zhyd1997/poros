import type { Metadata } from "next";

const title = "Poros — Open-source Job Search Engine for AI Agents";
const description =
  "Search multiple sources, merge duplicates, and rank jobs through one open-source MCP server. Run Poros locally or deploy it to Cloudflare Workers.";

export const metadata: Metadata = {
  title,
  description,
  appleWebApp: { title: "Poros" },
  openGraph: { type: "website", title, description, siteName: "Poros" },
  twitter: { card: "summary", title, description },
};
