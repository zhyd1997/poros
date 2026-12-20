import type { SearchQuery } from "@workspace/core";
import { cleanText, type PorosEmploymentType } from "./http.js";

const UPSTREAM_EMPLOYMENT: Partial<Record<PorosEmploymentType, string>> = {
  "full-time": "full_time",
  "part-time": "part_time",
  contract: "contract",
};

export function parseTheirStackPage(cursor: string | null): number | null {
  const pageNum = cursor === null ? 0 : Number(cursor);
  if (
    !Number.isSafeInteger(pageNum) ||
    pageNum < 0 ||
    (cursor !== null && String(pageNum) !== cursor)
  )
    return null;
  return pageNum;
}

export function buildTheirStackBody(input: {
  query: SearchQuery;
  pageNum: number;
  pageLimit: number;
  defaultMaxAgeDays: number;
  countryCodes?: string[];
  companyDomains?: string[];
}): Record<string, unknown> | null {
  // TheirStack rejects commas inside job_title_or entries (HTTP 422).
  const cleanQuery = cleanText(input.query.text.replace(/,/g, " "));
  if (!cleanQuery) return null;

  const body: Record<string, unknown> = {
    job_title_or: [cleanQuery],
    page: input.pageNum,
    limit: input.pageLimit,
  };
  if (input.countryCodes) body.job_country_code_or = input.countryCodes;
  if (input.companyDomains) body.company_domain_or = input.companyDomains;

  if (input.query.filters.remote === true) body.workplace_types_or = ["remote"];
  else if (input.query.filters.remote === false)
    body.workplace_types_or = ["on_site", "hybrid"];

  if (input.query.filters.employmentTypes?.length) {
    const mapped = input.query.filters.employmentTypes.map(
      (t) => UPSTREAM_EMPLOYMENT[t],
    );
    if (mapped.every((v): v is string => v !== undefined))
      body.employment_statuses_or = mapped;
  }

  // TheirStack mandates at least one posted_at_* or company filter on every search.
  if (input.query.filters.publishedFrom)
    body.posted_at_gte = input.query.filters.publishedFrom.slice(0, 10);
  if (input.query.filters.publishedUntil)
    body.posted_at_lte = input.query.filters.publishedUntil.slice(0, 10);
  if (
    !input.query.filters.publishedFrom &&
    !input.query.filters.publishedUntil &&
    !input.companyDomains
  )
    body.posted_at_max_age_days = input.defaultMaxAgeDays;
  return body;
}

export function nextTheirStackCursor(input: {
  returned: number;
  pageNum: number;
  pageLimit: number;
  total?: number;
}): string | null {
  const hasMore =
    input.returned >= input.pageLimit &&
    (input.total === undefined ||
      (input.pageNum + 1) * input.pageLimit < input.total);
  return hasMore ? String(input.pageNum + 1) : null;
}
