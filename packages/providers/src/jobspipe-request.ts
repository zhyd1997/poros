import type { SearchQuery } from "@workspace/core";
import type { PorosEmploymentType } from "./http.js";

const UPSTREAM_EMPLOYMENT: Partial<Record<PorosEmploymentType, string>> = {
  "full-time": "full-time",
  "part-time": "part-time",
  contract: "contract",
};

export function jobsPipeEndpoint(sandbox: boolean): string {
  return sandbox
    ? "https://api.jobspipe.dev/v1/sandbox/jobs/search"
    : "https://api.jobspipe.dev/v1/jobs/search";
}

export function buildJobsPipeBody(input: {
  query: SearchQuery;
  limit: number;
  cursor: string | null;
  sources?: string[];
  searchField: "title" | "description";
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    limit: Math.min(input.limit, 500),
  };
  if (input.searchField === "description")
    body.description_or = [input.query.text];
  else body.job_title_or = [input.query.text];

  if (input.sources) body.source_or = input.sources;
  if (input.query.filters.remote !== undefined)
    body.remote = input.query.filters.remote;
  if (input.query.filters.employmentTypes?.length) {
    const mapped = input.query.filters.employmentTypes.map(
      (t) => UPSTREAM_EMPLOYMENT[t],
    );
    if (mapped.every((v): v is string => v !== undefined))
      body.employment_type_or = mapped;
  }
  if (input.query.filters.publishedFrom)
    body.posted_at_gte = input.query.filters.publishedFrom.slice(0, 10);
  if (input.query.filters.publishedUntil)
    body.posted_at_lte = input.query.filters.publishedUntil.slice(0, 10);
  if (input.cursor !== null) body.cursor = input.cursor;
  return body;
}

export function nextJobsPipeCursor(
  next: string | null | undefined,
): string | null {
  return next && next.trim() ? next : null;
}
