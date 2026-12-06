import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  applyDescriptionContent,
  applyNormalizedPublishedAt,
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

const configSchema = z.strictObject({
  boards: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).min(1),
});
const envelope = z.object({ jobs: z.array(z.unknown()) });
const row = z.object({
  id: z.int().positive(),
  internal_job_id: z.int().positive().nullable(),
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

export function createGreenhouseProvider(
  config: unknown,
  deps: HttpDependencies = {},
): SearchProvider {
  const parsed = configSchema.safeParse(config);
  if (!parsed.success)
    throw new TypeError("Invalid Greenhouse board configuration");
  const boards = [...new Set(parsed.data.boards)];
  return {
    id: "greenhouse",
    capabilities: structuredClone(greenhouseCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      // A bare board token starts a board. A board:id cursor resumes its matches.
      const [token, after] = ctx.cursor?.split(":") ?? [];
      const afterId = after === undefined ? 0 : Number(after);
      const index = ctx.cursor === null ? 0 : boards.indexOf(token ?? "");
      if (
        after !== undefined &&
        (!Number.isSafeInteger(afterId) ||
          afterId <= 0 ||
          ctx.cursor !== token + ":" + afterId)
      )
        return fail(page, "greenhouse", "invalid-request");
      const board = boards[index];
      if (!board || !Number.isSafeInteger(ctx.limit) || ctx.limit < 1)
        return fail(page, "greenhouse", "invalid-request");
      const payload = await requestJson(
        "greenhouse",
        "https://boards-api.greenhouse.io/v1/boards/" +
          board +
          "/jobs?content=true",
        {},
        ctx,
        deps,
        page,
      );
      page.nextCursor = boards[index + 1] ?? null;
      if (page.errors.length) return page;
      const parsed = envelope.safeParse(payload);
      if (!parsed.success) return fail(page, "greenhouse", "invalid-response");
      const terms = cleanText(query.text).toLowerCase().split(" ");
      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      const matches = [];
      for (const raw of parsed.data.jobs) {
        const item = row.safeParse(raw);
        if (!item.success) {
          fail(page, "greenhouse", "invalid-response");
          continue;
        }
        const data = item.data;
        if (data.internal_job_id === null || data.id <= afterId) continue;
        const url = publicUrl(data.absolute_url);
        const title = cleanText(data.title);
        if (!url || !title) {
          fail(page, "greenhouse", "invalid-response");
          continue;
        }
        const content = plainText(data.content ?? "");
        const location = cleanText(data.location?.name ?? "");
        const text = [title, content, location].join(" ").toLowerCase();
        if (!terms.every((term) => text.includes(term))) continue;
        const evidence = data.updated_at
          ? [
              {
                field: "updated_at",
                excerpt: data.updated_at,
                status: "confirmed" as const,
              },
            ]
          : [];
        const job = opportunity(title, {
          provider: "greenhouse",
          postingId: board + ":" + data.id,
          url: url.href,
          retrievedAt,
          evidence,
        });
        applyDescriptionContent(job, content);
        if (data.company_name && cleanText(data.company_name)) {
          job.company = cleanText(data.company_name);
          setFieldState(job, "company", "confirmed");
        }
        if (location) {
          job.locations = [location];
          setFieldState(job, "locations", "confirmed");
        }
        if (data.language && cleanText(data.language)) {
          job.language = cleanText(data.language);
          setFieldState(job, "language", "confirmed");
        }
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
        matches.push({ id: data.id, job });
      }
      matches.sort((a, b) => a.id - b.id);
      const batch = matches.slice(0, ctx.limit);
      page.opportunities = batch.map((item) => item.job);
      if (matches.length > batch.length)
        page.nextCursor = board + ":" + batch[batch.length - 1]!.id;
      return page;
    },
  };
}
