import type { DiscoveryPlan } from "./web-discovery.js";
import { shapeScopedQuery } from "./web-discovery.js";

export function buildExaSearchBody(input: {
  queryText: string;
  activePlan: DiscoveryPlan;
  searchType: string;
  numResults: number;
  startPublishedDate?: string;
  endPublishedDate?: string;
  userLocation?: string;
  contentsParam?: Record<string, unknown>;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query: shapeScopedQuery(input.queryText, input.activePlan),
    type: input.searchType,
    numResults: input.numResults,
  };
  if (
    input.activePlan.includeDomains &&
    input.activePlan.includeDomains.length > 0
  ) {
    body.includeDomains = input.activePlan.includeDomains;
  }
  if (input.activePlan.excludeDomains.length > 0) {
    body.excludeDomains = input.activePlan.excludeDomains;
  }
  if (input.startPublishedDate) {
    body.startPublishedDate = input.startPublishedDate;
  }
  if (input.endPublishedDate) {
    body.endPublishedDate = input.endPublishedDate;
  }
  if (input.userLocation) {
    body.userLocation = input.userLocation;
  }
  if (input.contentsParam) {
    body.contents = input.contentsParam;
  }
  return body;
}
