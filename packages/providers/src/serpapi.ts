import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  applyDescriptionContent,
  cleanText,
  containsSecret,
  fail,
  newPage,
  normalizeEmploymentType,
  opportunity,
  publicUrl,
  requestJson,
  resolveApiKey,
  setFieldState,
  type ProviderRuntimeDependencies,
} from "./http.js";

const configSchema = z.strictObject({
  gl: z
    .string()
    .regex(/^[a-z]{2}$/i)
    .optional(),
  hl: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z0-9]{2,4})?$/i)
    .optional(),
  location: z.string().trim().min(1).max(128).optional(),
  googleDomain: z
    .string()
    .regex(/^google\.[a-z.]{2,12}$/i)
    .optional(),
});

const envelopeSchema = z.object({
  error: z.string().optional(),
  jobs_results: z.array(z.unknown()).optional(),
  serpapi_pagination: z
    .object({
      next_page_token: z.string().min(1).nullish(),
    })
    .optional(),
});

const rowSchema = z.object({
  job_id: z.string().min(1).nullish(),
  title: z.string(),
  company_name: z.string().nullish(),
  location: z.string().nullish(),
  via: z.string().nullish(),
  share_link: z.string().nullish(),
  description: z.string().nullish(),
  detected_extensions: z
    .object({
      posted_at: z.string().nullish(),
      schedule_type: z.string().nullish(),
      work_from_home: z.boolean().nullish(),
      salary: z.string().nullish(),
    })
    .nullish(),
  apply_options: z
    .array(
      z.object({
        title: z.string().nullish(),
        link: z.string().nullish(),
      }),
    )
    .nullish(),
});

export const serpapiCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["language"],
};

export function createSerpApiProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid SerpApi configuration");
  const { gl, hl, location, googleDomain } = parsedConfig.data;

  return {
    id: "serpapi",
    capabilities: structuredClone(serpapiCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        (ctx.cursor !== null && !ctx.cursor.trim())
      )
        return fail(page, "serpapi", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "serpapi", "cancelled");

      const key = await resolveApiKey(deps, ["SERPAPI_API_KEY", "SERPAPI_KEY"]);
      if (!key) return fail(page, "serpapi", "unauthorized");

      const params = new URLSearchParams();
      params.set("engine", "google_jobs");
      params.set("q", query.text);
      params.set("api_key", key);
      if (gl) params.set("gl", gl.toLowerCase());
      const language =
        query.filters.language &&
        /^[a-z]{2}(?:-[a-z0-9]{2,4})?$/i.test(query.filters.language)
          ? query.filters.language.toLowerCase()
          : hl?.toLowerCase();
      if (language) params.set("hl", language);
      if (location) params.set("location", location);
      if (googleDomain) params.set("google_domain", googleDomain.toLowerCase());
      if (ctx.cursor !== null) params.set("next_page_token", ctx.cursor);

      const payload = await requestJson(
        "serpapi",
        "https://serpapi.com/search.json?" + params.toString(),
        { method: "GET" },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "serpapi", "invalid-response");
      if (parsed.data.error && !parsed.data.jobs_results?.length) {
        // Empty Google Jobs responses can include an informational error string; treat missing results safely.
        if (/hasn't returned any results/i.test(parsed.data.error)) return page;
        return fail(page, "serpapi", "unavailable", false);
      }

      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      for (const raw of parsed.data.jobs_results ?? []) {
        const item = rowSchema.safeParse(raw);
        if (!item.success) {
          fail(page, "serpapi", "invalid-response");
          continue;
        }
        const data = item.data;
        const firstApplyRaw = data.apply_options?.find((opt) =>
          opt.link ? publicUrl(opt.link) !== null : false,
        )?.link;
        const primaryUrl =
          (firstApplyRaw ? publicUrl(firstApplyRaw) : null) ??
          (data.share_link ? publicUrl(data.share_link) : null);
        const title = cleanText(data.title);
        if (!primaryUrl || !title) {
          fail(page, "serpapi", "invalid-response");
          continue;
        }
        const evidence: {
          field: string;
          excerpt: string;
          status?: "confirmed" | "inferred" | "unknown" | "conflicting";
        }[] = [];
        if (data.via && cleanText(data.via)) {
          evidence.push({
            field: "via",
            excerpt: cleanText(data.via),
            status: "confirmed",
          });
        }
        // Google Jobs returns relative strings like "2 days ago"; keep as evidence rather than fabricating exact ISO timestamps.
        if (data.detected_extensions?.posted_at) {
          const postedText = cleanText(data.detected_extensions.posted_at);
          if (postedText) {
            evidence.push({
              field: "relative_posted_at",
              excerpt: postedText,
              status: "inferred",
            });
          }
        }
        const job = opportunity(title, {
          provider: "serpapi",
          postingId: data.job_id ? cleanText(data.job_id) : null,
          url: primaryUrl.href,
          retrievedAt,
          evidence,
        });
        if (firstApplyRaw) {
          const apply = publicUrl(firstApplyRaw);
          if (apply) job.applicationUrl = apply.href;
        }
        if (data.company_name && cleanText(data.company_name)) {
          job.company = cleanText(data.company_name);
          setFieldState(job, "company", "confirmed");
        }
        if (data.location && cleanText(data.location)) {
          job.locations = [cleanText(data.location)];
          setFieldState(job, "locations", "confirmed");
        }
        if (data.detected_extensions?.work_from_home === true) {
          job.remoteEligible = true;
          setFieldState(job, "remoteEligible", "confirmed");
        }
        const emp = normalizeEmploymentType(
          data.detected_extensions?.schedule_type,
        );
        if (emp) {
          job.employmentTypes = [emp];
          setFieldState(job, "employmentTypes", "confirmed");
        }
        const desc = data.description ? cleanText(data.description) : "";
        applyDescriptionContent(job, desc);
        enrichOpportunityFromText(job, {
          title,
          text: [desc, data.detected_extensions?.salary ?? ""].join(" "),
          locationText: data.location,
        });
        if (containsSecret(job, key)) {
          fail(page, "serpapi", "invalid-response");
          continue;
        }
        page.opportunities.push(job);
        if (page.opportunities.length >= ctx.limit) break;
      }

      const token = parsed.data.serpapi_pagination?.next_page_token ?? null;
      page.nextCursor =
        token && token.trim() && !token.includes(key) ? token : null;
      return page;
    },
  };
}
