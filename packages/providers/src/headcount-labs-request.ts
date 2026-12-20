import type { SearchQuery } from "@workspace/core";

export function buildHeadcountLabsUrl(input: {
  query: SearchQuery;
  limit: number;
  cursor: string | null;
  country?: string;
  source?: string;
}): string {
  const params = new URLSearchParams();
  params.set("currentness", "current");
  params.set("q", input.query.text);
  params.set("limit", String(Math.min(input.limit, 250)));
  if (input.country) params.set("country", input.country);
  if (input.source) params.set("source", input.source);
  if (input.query.filters.remote === true)
    params.set("work_arrangement", "remote");
  if (input.query.filters.publishedFrom)
    params.set("posted_since", input.query.filters.publishedFrom);
  if (input.query.filters.publishedUntil)
    params.set("posted_until", input.query.filters.publishedUntil);
  if (input.cursor !== null) params.set("cursor", input.cursor);
  return "https://api.headcountlabs.com/v1/jobs?" + params.toString();
}

export function nextHeadcountLabsCursor(
  next: string | null | undefined,
): string | null {
  return next && next.trim() ? next : null;
}
