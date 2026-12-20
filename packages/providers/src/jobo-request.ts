import type { SearchQuery } from "@workspace/core";
import type { PorosEmploymentType } from "./http.js";

const UPSTREAM_EMPLOYMENT: Partial<Record<PorosEmploymentType, string>> = {
  "full-time": "full-time",
  "part-time": "part-time",
  contract: "contract",
  freelance: "freelance",
};

export function parseJoboPage(cursor: string | null): number | null {
  const pageNum = cursor === null ? 1 : Number(cursor);
  if (
    !Number.isSafeInteger(pageNum) ||
    pageNum < 1 ||
    (cursor !== null && String(pageNum) !== cursor)
  )
    return null;
  return pageNum;
}

export function buildJoboBody(input: {
  query: SearchQuery;
  pageNum: number;
  pageSize: number;
  sources?: string[];
  sort: string;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    queries: [input.query.text],
    page: input.pageNum,
    page_size: input.pageSize,
    sort: input.sort,
  };
  if (input.sources) body.sources = input.sources;
  if (input.query.filters.remote === true) body.work_models = ["remote"];
  else if (input.query.filters.remote === false)
    body.work_models = ["onsite", "hybrid"];
  if (input.query.filters.employmentTypes?.length) {
    const mapped = input.query.filters.employmentTypes.map(
      (t) => UPSTREAM_EMPLOYMENT[t],
    );
    if (mapped.every((v): v is string => v !== undefined))
      body.employment_types = mapped;
  }
  if (
    input.query.filters.language &&
    /^[a-z]{2}$/i.test(input.query.filters.language)
  )
    body.languages = [input.query.filters.language.toLowerCase()];
  if (input.query.filters.publishedFrom)
    body.posted_after = input.query.filters.publishedFrom;
  if (input.query.filters.publishedUntil)
    body.posted_before = input.query.filters.publishedUntil;
  return body;
}

export function nextJoboCursor(input: {
  returned: number;
  pageNum: number;
  pageSize: number;
  total?: number;
}): string | null {
  const hasMore =
    input.returned >= input.pageSize &&
    input.pageNum * input.pageSize < 100_000 &&
    (input.total === undefined || input.pageNum * input.pageSize < input.total);
  return hasMore ? String(input.pageNum + 1) : null;
}
