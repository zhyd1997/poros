import { buildFirecrawlQuery, type DiscoveryPlan } from "./web-discovery.js";

export function buildFirecrawlSearchBody(input: {
  queryText: string;
  activePlan: DiscoveryPlan;
  limit: number;
  tbs?: string;
  country?: string;
  location?: string;
  ignoreInvalidURLs?: boolean;
  contentMode: "snippet" | "markdown";
}): Record<string, unknown> {
  // Firecrawl /v2/search uses documented query operators (`site:`, `-site:`),
  // `limit`, `sources`, optional `tbs`/`country`/`location`, and `scrapeOptions`.
  const body: Record<string, unknown> = {
    query: buildFirecrawlQuery(input.queryText, input.activePlan, 500),
    limit: input.limit,
    sources: [{ type: "web" }],
  };
  if (input.tbs) body.tbs = input.tbs;
  if (input.country) body.country = input.country;
  if (input.location) body.location = input.location;
  if (input.ignoreInvalidURLs !== undefined) {
    body.ignoreInvalidURLs = input.ignoreInvalidURLs;
  }
  if (input.contentMode === "markdown") {
    body.scrapeOptions = {
      formats: ["markdown"],
      onlyMainContent: true,
    };
  }
  return body;
}
