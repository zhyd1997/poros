import type {
  JobOpportunity,
  ProviderCapabilities,
  ProviderContext,
  ProviderSearchResult,
  SearchProvider,
} from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  applyDescriptionContent,
  applyNormalizedPublishedAt,
  cleanRequisitionId,
  cleanText,
  fail,
  newPage,
  opportunity,
  plainText,
  publicUrl,
  requestJson,
  setFieldState,
  type HttpDependencies,
} from "./http.js";
import { setCleanTextField } from "./http/mapping.js";

const configSchema = z.strictObject({
  boards: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).min(1),
});
const envelope = z.object({ jobs: z.array(z.unknown()) });
const row = z.object({
  id: z.int().positive(),
  internal_job_id: z.int().positive().nullable(),
  requisition_id: z.unknown().optional(),
  title: z.string(),
  company_name: z.string().nullish(),
  absolute_url: z.string(),
  location: z.object({ name: z.string() }).nullish(),
  language: z.string().nullish(),
  content: z.string().nullish(),
  first_published: z.iso.datetime({ offset: true }).nullish(),
  updated_at: z.iso.datetime({ offset: true }).nullish(),
});

export const greenhouseCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: [],
};

function parseCursor(
  cursor: string | null,
  boards: readonly string[],
): { board: string; index: number; afterId: number } | null {
  const [token, after] = cursor?.split(":") ?? [];
  const afterId = after === undefined ? 0 : Number(after);
  const index = cursor === null ? 0 : boards.indexOf(token ?? "");
  if (
    after !== undefined &&
    (!Number.isSafeInteger(afterId) ||
      afterId <= 0 ||
      cursor !== token + ":" + afterId)
  ) {
    return null;
  }
  const board = boards[index];
  return board ? { board, index, afterId } : null;
}

function mapGreenhouseRow(
  raw: unknown,
  board: string,
  afterId: number,
  terms: readonly string[],
  retrievedAt: string,
): { skip: true } | { invalid: true } | { id: number; job: JobOpportunity } {
  const item = row.safeParse(raw);
  if (!item.success) return { invalid: true };
  const data = item.data;
  if (data.internal_job_id === null || data.id <= afterId)
    return { skip: true };
  const url = publicUrl(data.absolute_url);
  const title = cleanText(data.title);
  if (!url || !title) return { invalid: true };

  const content = plainText(data.content ?? "");
  const location = cleanText(data.location?.name ?? "");
  const text = [title, content, location].join(" ").toLowerCase();
  if (!terms.every((term) => text.includes(term))) return { skip: true };

  const evidence = data.updated_at
    ? [
        {
          field: "updated_at",
          excerpt: data.updated_at,
          status: "confirmed" as const,
        },
      ]
    : [];
  const employerRequisitionId = cleanRequisitionId(data.requisition_id);
  const job = opportunity(title, {
    provider: "greenhouse",
    postingId: board + ":" + data.id,
    ...(employerRequisitionId ? { employerRequisitionId } : {}),
    url: url.href,
    retrievedAt,
    evidence,
  });
  applyDescriptionContent(job, content);
  setCleanTextField(job, "company", data.company_name);
  if (location) {
    job.locations = [location];
    setFieldState(job, "locations", "confirmed");
  }
  setCleanTextField(job, "language", data.language);
  if (data.first_published) {
    applyNormalizedPublishedAt(job, data.first_published, "confirmed");
    job.sources[0]!.evidence.push({
      field: "publishedAt",
      excerpt: data.first_published,
      status: "confirmed",
    });
  }
  if (data.updated_at) {
    job.updatedAt = data.updated_at;
    setFieldState(job, "updatedAt", "confirmed");
  }
  enrichOpportunityFromText(job, {
    title,
    text: content,
    locationText: location,
  });
  return { id: data.id, job };
}

function collectGreenhouseMatches(params: {
  jobs: readonly unknown[];
  board: string;
  afterId: number;
  terms: readonly string[];
  retrievedAt: string;
  page: ProviderSearchResult;
}): { id: number; job: JobOpportunity }[] {
  const matches: { id: number; job: JobOpportunity }[] = [];
  for (const raw of params.jobs) {
    const mapped = mapGreenhouseRow(
      raw,
      params.board,
      params.afterId,
      params.terms,
      params.retrievedAt,
    );
    if ("invalid" in mapped)
      fail(params.page, "greenhouse", "invalid-response");
    else if (!("skip" in mapped)) matches.push(mapped);
  }
  matches.sort((a, b) => a.id - b.id);
  return matches;
}

async function runGreenhouseSearch(
  boards: readonly string[],
  queryText: string,
  ctx: ProviderContext,
  deps: HttpDependencies,
): Promise<ProviderSearchResult> {
  const page = newPage();
  const parsedCursor = parseCursor(ctx.cursor, boards);
  if (!parsedCursor || !Number.isSafeInteger(ctx.limit) || ctx.limit < 1) {
    return fail(page, "greenhouse", "invalid-request");
  }
  const payload = await requestJson({
    provider: "greenhouse",
    url: `https://boards-api.greenhouse.io/v1/boards/${parsedCursor.board}/jobs?content=true`,
    init: {},
    ctx,
    deps,
    page,
  });
  page.nextCursor = boards[parsedCursor.index + 1] ?? null;
  if (page.errors.length) return page;
  const parsed = envelope.safeParse(payload);
  if (!parsed.success) return fail(page, "greenhouse", "invalid-response");

  const matches = collectGreenhouseMatches({
    jobs: parsed.data.jobs,
    board: parsedCursor.board,
    afterId: parsedCursor.afterId,
    terms: cleanText(queryText).toLowerCase().split(" "),
    retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
    page,
  });
  const batch = matches.slice(0, ctx.limit);
  page.opportunities = batch.map((item) => item.job);
  if (matches.length > batch.length) {
    page.nextCursor = parsedCursor.board + ":" + batch[batch.length - 1]!.id;
  }
  return page;
}

export function createGreenhouseProvider(
  config: unknown,
  deps: HttpDependencies = {},
): SearchProvider {
  const parsed = configSchema.safeParse(config);
  if (!parsed.success) {
    throw new TypeError("Invalid Greenhouse board configuration");
  }
  const boards = [...new Set(parsed.data.boards)];
  return {
    id: "greenhouse",
    capabilities: structuredClone(greenhouseCapabilities),
    searchPage: (query, ctx) =>
      runGreenhouseSearch(boards, query.text, ctx, deps),
  };
}
