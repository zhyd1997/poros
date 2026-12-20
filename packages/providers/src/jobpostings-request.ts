import type { SearchQuery } from "@workspace/core";
import type { PorosEmploymentType } from "./http.js";

const UPSTREAM_EMPLOYMENT: Partial<Record<PorosEmploymentType, string>> = {
  "full-time": "full_time",
  "part-time": "part_time",
  contract: "contract",
};

export function buildJobPostingsUrl(input: {
  query: SearchQuery;
  limit: number;
  cursor: string | null;
  includeDescription: boolean;
  includeAttributed: boolean;
  source?: string;
}): string {
  const params = new URLSearchParams();
  params.set("q", input.query.text);
  params.set("limit", String(Math.min(input.limit, 100)));
  params.set("include_description", String(input.includeDescription));
  params.set("include_attributed", String(input.includeAttributed));
  if (input.source) params.set("source", input.source);
  if (input.query.filters.remote !== undefined)
    params.set("remote", String(input.query.filters.remote));
  if (input.query.filters.employmentTypes?.length === 1) {
    const mapped = UPSTREAM_EMPLOYMENT[input.query.filters.employmentTypes[0]!];
    if (mapped) params.set("employment_type", mapped);
  }
  if (input.query.filters.publishedFrom)
    params.set("posted_after", input.query.filters.publishedFrom);
  if (input.cursor !== null) params.set("cursor", input.cursor);
  return "https://api.jobpostingsapi.com/v1/jobs/search?" + params.toString();
}

export function jobPostingsCursorDecision(meta: {
  has_more?: boolean;
  next_cursor?: string | null;
}): { nextCursor: string | null; contradictory: boolean } {
  const hasMore = meta.has_more ?? false;
  const nextCursor = meta.next_cursor ?? null;
  const contradictory = hasMore && (!nextCursor || !nextCursor.trim());
  return {
    nextCursor: hasMore && nextCursor && nextCursor.trim() ? nextCursor : null,
    contradictory,
  };
}
