import { z } from "zod";
import type {
  FieldState,
  JobOpportunity,
  ProviderSearchResult,
} from "@workspace/core";
import { enrichOpportunityFromText } from "./extract.js";
import {
  applyDescriptionContent,
  applyNormalizedPublishedAt,
  cleanText,
  containsSecret,
  fail,
  normalizeEmploymentType,
  normalizeIsoTimestamp,
  normalizeSalaryPeriod,
  opportunity,
  plainText,
  publicUrl,
  setFieldState,
} from "./http.js";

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

export interface HeadcountLabsRowsInput {
  key: string;
  retrievedAt: string;
  limit: number;
}

function applyHeadcountCompany(
  job: JobOpportunity,
  data: z.infer<typeof rowSchema>,
  primaryPosting: z.infer<typeof postingSchema> | undefined,
): void {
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
  if (!arrangement.value) return;
  const norm = cleanText(arrangement.value).toLowerCase();
  if (norm === "remote") {
    job.remoteEligible = true;
    setFieldState(job, "remoteEligible", arrangement.fieldState);
  } else if (norm === "hybrid" || norm === "in_person" || norm === "onsite") {
    job.remoteEligible = false;
    setFieldState(job, "remoteEligible", arrangement.fieldState);
  }
}

function applyHeadcountEmployment(
  job: JobOpportunity,
  data: z.infer<typeof rowSchema>,
  primaryPosting: z.infer<typeof postingSchema> | undefined,
): void {
  const empRaw =
    unwrap(data.employment_type).value ??
    (primaryPosting ? unwrap(primaryPosting.employment_type).value : null);
  const empState = unwrap(data.employment_type).value
    ? unwrap(data.employment_type).fieldState
    : primaryPosting
      ? unwrap(primaryPosting.employment_type).fieldState
      : "confirmed";
  const emp = normalizeEmploymentType(empRaw);
  if (!emp) return;
  job.employmentTypes = [emp];
  setFieldState(job, "employmentTypes", empState);
}

function collectHeadcountLocations(data: z.infer<typeof rowSchema>): {
  locations: string[];
  state: FieldState;
} {
  const locations: string[] = [];
  let state: FieldState = "confirmed";
  for (const locEntry of data.locations ?? []) {
    const loc = unwrap(locEntry);
    if (!loc.value) continue;
    const formatted = [loc.value.city, loc.value.region, loc.value.country]
      .filter(Boolean)
      .map((part) => cleanText(part!))
      .join(", ");
    if (!formatted) continue;
    locations.push(formatted);
    if (loc.fieldState === "inferred") state = "inferred";
  }
  return { locations, state };
}

function applyHeadcountDatesAndPay(
  job: JobOpportunity,
  data: z.infer<typeof rowSchema>,
  primaryPosting: z.infer<typeof postingSchema> | undefined,
): void {
  const postedRaw =
    unwrap(data.posted_at).value ??
    (primaryPosting ? unwrap(primaryPosting.posted_at).value : null);
  const postedState = unwrap(data.posted_at).value
    ? unwrap(data.posted_at).fieldState
    : primaryPosting
      ? unwrap(primaryPosting.posted_at).fieldState
      : "confirmed";
  applyNormalizedPublishedAt(job, postedRaw, postedState);
  const updated = normalizeIsoTimestamp(data.job_updated_at);
  if (updated) {
    job.updatedAt = updated.timestamp;
    setFieldState(job, "updatedAt", "confirmed");
  }
  if (!primaryPosting) return;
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

function applyHeadcountLabsFields(
  job: JobOpportunity,
  data: z.infer<typeof rowSchema>,
  primaryPosting: z.infer<typeof postingSchema> | undefined,
): void {
  applyHeadcountCompany(job, data, primaryPosting);
  applyHeadcountEmployment(job, data, primaryPosting);
  const { locations, state } = collectHeadcountLocations(data);
  if (locations.length) {
    job.locations = [...new Set(locations)];
    setFieldState(job, "locations", state);
  }
  applyHeadcountDatesAndPay(job, data, primaryPosting);
  const descField = unwrap(data.description);
  const desc = descField.value ? plainText(descField.value) : "";
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title: job.title,
    text: desc,
    locationText: locations[0],
  });
}

function mapHeadcountLabsRow(
  page: ProviderSearchResult,
  raw: unknown,
  input: HeadcountLabsRowsInput,
): JobOpportunity | null {
  const { key, retrievedAt } = input;

  const item = rowSchema.safeParse(raw);
  if (!item.success) {
    fail(page, "headcount-labs", "invalid-response");
    return null;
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
    return null;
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

  applyHeadcountLabsFields(job, data, primaryPosting);
  if (containsSecret(job, key)) {
    fail(page, "headcount-labs", "invalid-response");
    return null;
  }
  return job;
}

export function collectHeadcountLabsRows(
  page: ProviderSearchResult,
  rows: unknown[],
  input: HeadcountLabsRowsInput,
): void {
  for (const raw of rows) {
    const job = mapHeadcountLabsRow(page, raw, input);
    if (!job) continue;
    page.opportunities.push(job);
    if (page.opportunities.length >= input.limit) break;
  }
}
