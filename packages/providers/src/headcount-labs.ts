import type {
  FieldState,
  ProviderCapabilities,
  SearchProvider,
} from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  cleanText,
  containsSecret,
  fail,
  newPage,
  normalizeEmploymentType,
  normalizeIsoTimestamp,
  normalizeSalaryPeriod,
  opportunity,
  plainText,
  publicUrl,
  requestJson,
  resolveApiKey,
  setFieldState,
  type ProviderRuntimeDependencies,
} from "./http.js";

const configSchema = z.strictObject({
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  source: z
    .string()
    .regex(/^[a-z0-9_-]{1,64}$/i)
    .optional(),
});

function stateValue<T extends z.ZodTypeAny>(inner: T) {
  return z.union([
    z.object({
      state: z.string(),
      value: inner.nullish(),
    }),
    inner,
    z.null(),
  ]);
}

function unwrap<T>(
  raw: { state: string; value?: T | null } | T | null | undefined,
): { value: T | null; fieldState: FieldState } {
  if (raw === null || raw === undefined)
    return { value: null, fieldState: "unknown" };
  if (typeof raw === "object" && "state" in (raw as Record<string, unknown>)) {
    const obj = raw as { state: string; value?: T | null };
    if (obj.value === null || obj.value === undefined)
      return { value: null, fieldState: "unknown" };
    return {
      value: obj.value,
      fieldState: obj.state === "known" ? "confirmed" : "inferred",
    };
  }
  return { value: raw as T, fieldState: "confirmed" };
}

const locationObjSchema = z.object({
  city: z.string().nullish(),
  region: z.string().nullish(),
  country: z.string().nullish(),
});

const postingSchema = z.object({
  posting_id: z.string().nullish(),
  source: z.string().nullish(),
  source_type: z.string().nullish(),
  source_posting_id: z.string().nullish(),
  posting_url: stateValue(z.string()).optional(),
  application_url: stateValue(z.string()).optional(),
  posted_at: stateValue(z.string()).optional(),
  employment_type: stateValue(z.string()).optional(),
  pay_min: z.number().nonnegative().nullish(),
  pay_max: z.number().nonnegative().nullish(),
  pay_currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullish(),
  pay_interval: z.string().nullish(),
});

const rowSchema = z.object({
  job_id: z.string().min(1),
  title: stateValue(z.string()),
  employer_name: stateValue(z.string()).optional(),
  description: stateValue(z.string()).optional(),
  work_arrangement: stateValue(z.string()).optional(),
  employment_type: stateValue(z.string()).optional(),
  locations: z.array(stateValue(locationObjSchema)).nullish(),
  posted_at: stateValue(z.string()).optional(),
  job_first_seen_at: z.string().nullish(),
  job_updated_at: z.string().nullish(),
  postings: z.array(postingSchema).nullish(),
});

const envelopeSchema = z.object({
  data: z.array(z.unknown()),
  next_cursor: z.string().nullish(),
});

export const headcountLabsCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "publishedFrom", "publishedUntil"],
};

export function createHeadcountLabsProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid Headcount Labs configuration");
  const { country, source } = parsedConfig.data;

  return {
    id: "headcount-labs",
    capabilities: structuredClone(headcountLabsCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        (ctx.cursor !== null && !ctx.cursor.trim())
      )
        return fail(page, "headcount-labs", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "headcount-labs", "cancelled");

      const key = await resolveApiKey(deps, ["HEADCOUNTLABS_API_KEY"]);
      if (!key) return fail(page, "headcount-labs", "unauthorized");

      const params = new URLSearchParams();
      params.set("currentness", "current");
      params.set("q", query.text);
      params.set("limit", String(Math.min(ctx.limit, 250)));
      if (country) params.set("country", country);
      if (source) params.set("source", source);
      if (query.filters.remote === true)
        params.set("work_arrangement", "remote");
      if (query.filters.publishedFrom)
        params.set("posted_since", query.filters.publishedFrom);
      if (query.filters.publishedUntil)
        params.set("posted_until", query.filters.publishedUntil);
      if (ctx.cursor !== null) params.set("cursor", ctx.cursor);

      const payload = await requestJson(
        "headcount-labs",
        "https://api.headcountlabs.com/v1/jobs?" + params.toString(),
        {
          method: "GET",
          headers: { Authorization: "Bearer " + key },
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success)
        return fail(page, "headcount-labs", "invalid-response");

      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      for (const raw of parsed.data.data) {
        const item = rowSchema.safeParse(raw);
        if (!item.success) {
          fail(page, "headcount-labs", "invalid-response");
          continue;
        }
        const data = item.data;
        const titleField = unwrap(data.title);
        const title = titleField.value ? cleanText(titleField.value) : "";
        const primaryPosting = data.postings?.find((p) => {
          const u = unwrap(p.posting_url).value;
          return u ? publicUrl(u) !== null : false;
        });
        const primaryUrlStr = primaryPosting
          ? unwrap(primaryPosting.posting_url).value
          : null;
        const url = primaryUrlStr ? publicUrl(primaryUrlStr) : null;
        if (!title || !url) {
          fail(page, "headcount-labs", "invalid-response");
          continue;
        }

        const upstreamSource =
          primaryPosting?.source ?? primaryPosting?.source_type ?? null;
        const scopedPostingId =
          upstreamSource && primaryPosting?.source_posting_id
            ? `${upstreamSource}:${primaryPosting.source_posting_id}`
            : data.job_id;

        const evidence: {
          field: string;
          excerpt: string;
          status?: FieldState;
        }[] = [
          {
            field: "attribution",
            excerpt: "Headcount Labs (https://headcountlabs.com) · ODbL 1.0",
            status: "confirmed",
          },
        ];
        if (data.job_first_seen_at && cleanText(data.job_first_seen_at)) {
          evidence.push({
            field: "first_seen_at",
            excerpt: cleanText(data.job_first_seen_at),
            status: "confirmed",
          });
        }

        const job = opportunity(title, {
          provider: "headcount-labs",
          postingId: scopedPostingId,
          url: url.href,
          retrievedAt,
          evidence,
        });

        const applyRaw = primaryPosting
          ? unwrap(primaryPosting.application_url).value
          : null;
        if (applyRaw) {
          const apply = publicUrl(applyRaw);
          if (apply) job.applicationUrl = apply.href;
        }

        const employer = unwrap(data.employer_name);
        if (employer.value && cleanText(employer.value)) {
          job.company = cleanText(employer.value);
          setFieldState(job, "company", employer.fieldState);
        }

        const arrangement = unwrap(data.work_arrangement);
        if (arrangement.value) {
          const norm = cleanText(arrangement.value).toLowerCase();
          if (norm === "remote") {
            job.remoteEligible = true;
            setFieldState(job, "remoteEligible", arrangement.fieldState);
          } else if (
            norm === "hybrid" ||
            norm === "in_person" ||
            norm === "onsite"
          ) {
            job.remoteEligible = false;
            setFieldState(job, "remoteEligible", arrangement.fieldState);
          }
        }

        const empRaw =
          unwrap(data.employment_type).value ??
          (primaryPosting
            ? unwrap(primaryPosting.employment_type).value
            : null);
        const empState = unwrap(data.employment_type).value
          ? unwrap(data.employment_type).fieldState
          : primaryPosting
            ? unwrap(primaryPosting.employment_type).fieldState
            : "confirmed";
        const emp = normalizeEmploymentType(empRaw);
        if (emp) {
          job.employmentTypes = [emp];
          setFieldState(job, "employmentTypes", empState);
        }

        const locs: string[] = [];
        let locState: FieldState = "confirmed";
        for (const locEntry of data.locations ?? []) {
          const loc = unwrap(locEntry);
          if (!loc.value) continue;
          const formatted = [
            loc.value.city,
            loc.value.region,
            loc.value.country,
          ]
            .filter(Boolean)
            .map((part) => cleanText(part!))
            .join(", ");
          if (formatted) {
            locs.push(formatted);
            if (loc.fieldState === "inferred") locState = "inferred";
          }
        }
        if (locs.length) {
          job.locations = [...new Set(locs)];
          setFieldState(job, "locations", locState);
        }

        const postedRaw =
          unwrap(data.posted_at).value ??
          (primaryPosting ? unwrap(primaryPosting.posted_at).value : null);
        const posted = normalizeIsoTimestamp(postedRaw);
        if (posted) {
          job.publishedAt = posted.timestamp;
          setFieldState(
            job,
            "publishedAt",
            unwrap(data.posted_at).value
              ? unwrap(data.posted_at).fieldState
              : primaryPosting
                ? unwrap(primaryPosting.posted_at).fieldState
                : "confirmed",
          );
        }

        const updated = normalizeIsoTimestamp(data.job_updated_at);
        if (updated) {
          job.updatedAt = updated.timestamp;
          setFieldState(job, "updatedAt", "confirmed");
        }

        if (primaryPosting) {
          const min = primaryPosting.pay_min ?? null;
          const max = primaryPosting.pay_max ?? null;
          if (
            (min !== null || max !== null) &&
            (min === null || max === null || min <= max)
          ) {
            job.salary = {
              min,
              max,
              currency: primaryPosting.pay_currency ?? null,
              period: normalizeSalaryPeriod(primaryPosting.pay_interval),
            };
            setFieldState(job, "salary", "confirmed");
          }
        }

        const descField = unwrap(data.description);
        const desc = descField.value ? plainText(descField.value) : "";
        if (desc) job.excerpt = desc.slice(0, 2000) || null;
        enrichOpportunityFromText(job, {
          title,
          text: desc,
          locationText: locs[0],
        });
        if (containsSecret(job, key)) {
          fail(page, "headcount-labs", "invalid-response");
          continue;
        }
        page.opportunities.push(job);
        if (page.opportunities.length >= ctx.limit) break;
      }

      const next = parsed.data.next_cursor ?? null;
      page.nextCursor = next && next.trim() ? next : null;
      return page;
    },
  };
}
