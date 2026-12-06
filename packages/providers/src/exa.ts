import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  cleanText,
  containsSecret,
  fail,
  newPage,
  opportunity,
  publicUrl,
  requestJson,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "./http.js";

export {
  environmentCredentialResolver,
  type CredentialResolver,
} from "./http.js";

const envelope = z.object({
  results: z.array(z.unknown()),
  costDollars: z
    .object({ total: z.number().nonnegative().optional() })
    .nullish(),
});
const result = z.object({
  title: z.string(),
  url: z.string(),
  publishedDate: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
});
const greenhouseHosts = ["boards.greenhouse.io", "job-boards.greenhouse.io"];
const domains = [...greenhouseHosts, "jobs.lever.co", "jobs.ashbyhq.com"];

export const exaCapabilities: ProviderCapabilities = {
  pagination: false,
  filters: [],
};

function isPosting(url: URL) {
  if (greenhouseHosts.includes(url.hostname))
    return /^\/[\w-]+\/jobs\/\d+\/?$/.test(url.pathname);
  return (
    domains.includes(url.hostname) &&
    /^\/[\w-]+\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\/?$/i.test(
      url.pathname,
    )
  );
}

export function createExaProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  if (!z.strictObject({}).safeParse(config).success)
    throw new TypeError("Invalid Exa configuration");
  return {
    id: "exa",
    capabilities: structuredClone(exaCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        ctx.cursor !== null ||
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1
      )
        return fail(page, "exa", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "exa", "cancelled");
      const key = await resolveApiKey(deps, ["EXA_API_KEY"]);
      if (!key) return fail(page, "exa", "unauthorized");
      const payload = await requestJson(
        "exa",
        "https://api.exa.ai/search",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-api-key": key },
          body: JSON.stringify({
            query: query.text,
            type: "auto",
            numResults: Math.min(ctx.limit, 100),
            includeDomains: domains,
            contents: { highlights: true },
          }),
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelope.safeParse(payload);
      if (!parsed.success) return fail(page, "exa", "invalid-response");
      if (parsed.data.costDollars?.total !== undefined)
        page.usage.estimatedCost = {
          basis: "Exa costDollars.total",
          amount: parsed.data.costDollars.total,
          currency: "USD",
        };
      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      for (const raw of parsed.data.results) {
        const item = result.safeParse(raw);
        if (!item.success) {
          fail(page, "exa", "invalid-response");
          continue;
        }
        const { url: rawUrl, title, highlights, publishedDate } = item.data;
        const url = publicUrl(rawUrl);
        if (!url || !isPosting(url)) continue;
        // Preserve page published/indexed date only as source evidence, never as confirmed job publishedAt.
        const evidence =
          publishedDate && cleanText(publishedDate)
            ? [
                {
                  field: "indexed_at",
                  excerpt: cleanText(publishedDate),
                  status: "unknown" as const,
                },
              ]
            : [];
        const job = opportunity(cleanText(title), {
          provider: "exa",
          // The accepted ATS path contains a posting ID independent of tracking parameters.
          postingId: url.origin + url.pathname.replace(/\/$/, ""),
          url: url.href,
          retrievedAt,
          evidence,
        });
        job.excerpt =
          cleanText((highlights ?? []).join(" ")).slice(0, 2000) || null;
        enrichOpportunityFromText(job, { title: job.title, text: job.excerpt });
        if (!job.title || containsSecret(job, key)) {
          fail(page, "exa", "invalid-response");
          continue;
        }
        page.opportunities.push(job);
        if (page.opportunities.length >= ctx.limit) break;
      }
      return page;
    },
  };
}
