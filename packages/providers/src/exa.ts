import type { SearchProvider } from "@workspace/core";
import { z } from "zod";
import {
  cleanText,
  fail,
  newPage,
  opportunity,
  publicUrl,
  requestJson,
  type HttpDependencies,
} from "./http.js";

export type CredentialResolver = (
  name: "EXA_API_KEY",
) => string | undefined | Promise<string | undefined>;
export function environmentCredentialResolver(
  env: Readonly<Record<string, string | undefined>>,
): CredentialResolver {
  return () => env.EXA_API_KEY;
}
const envelope = z.object({
  results: z.array(z.unknown()),
  costDollars: z
    .object({ total: z.number().nonnegative().optional() })
    .nullish(),
});
const result = z.object({
  title: z.string(),
  url: z.string(),
  highlights: z.array(z.string()).nullish(),
});
const greenhouseHosts = ["boards.greenhouse.io", "job-boards.greenhouse.io"];
const domains = [...greenhouseHosts, "jobs.lever.co", "jobs.ashbyhq.com"];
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
  deps: HttpDependencies & { resolveCredential?: CredentialResolver } = {},
): SearchProvider {
  if (!z.strictObject({}).safeParse(config).success)
    throw new TypeError("Invalid Exa configuration");
  return {
    id: "exa",
    capabilities: { pagination: false, filters: [] },
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        ctx.cursor !== null ||
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1
      )
        return fail(page, "exa", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "exa", "cancelled");
      let key: string | undefined;
      try {
        key = await deps.resolveCredential?.("EXA_API_KEY");
      } catch {
        return fail(page, "exa", "unauthorized");
      }
      if (typeof key !== "string" || !/^[!-~]+$/.test(key))
        return fail(page, "exa", "unauthorized");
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
        const { url: rawUrl, title, highlights } = item.data;
        const url = publicUrl(rawUrl);
        if (!url || !isPosting(url)) continue;
        const job = opportunity(cleanText(title), {
          provider: "exa",
          // The accepted ATS path contains a posting ID independent of tracking parameters.
          postingId: url.origin + url.pathname.replace(/\/$/, ""),
          url: url.href,
          retrievedAt,
          evidence: [],
        });
        job.excerpt =
          cleanText((highlights ?? []).join(" ")).slice(0, 2000) || null;
        if (
          !job.title ||
          [job.title, job.excerpt, url.href].some((value) =>
            value?.includes(key),
          )
        ) {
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
