import type {
  FieldState,
  JobOpportunity,
  ProviderContext,
  ProviderSearchResult,
} from "@workspace/core";
import {
  containsSecret,
  fail,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "../http.js";
import {
  cleanText,
  normalizeIsoTimestamp,
  normalizeSalaryPeriod,
  setFieldState,
} from "./normalize.js";

export type EvidenceItem = {
  field: string;
  excerpt: string;
  status?: FieldState;
};

export function pushCleanEvidence(
  evidence: EvidenceItem[],
  field: string,
  raw: string | null | undefined,
  status: FieldState = "confirmed",
): void {
  if (!raw) return;
  const cleaned = cleanText(raw);
  if (cleaned) evidence.push({ field, excerpt: cleaned, status });
}

export function setCleanTextField(
  job: JobOpportunity,
  field: "company" | "seniority" | "language",
  raw: string | null | undefined,
  state: FieldState = "confirmed",
): void {
  if (!raw) return;
  const cleaned = cleanText(raw);
  if (!cleaned) return;
  job[field] = cleaned;
  setFieldState(job, field, state);
}

export function setUniqueCleanList(
  job: JobOpportunity,
  field: "locations" | "requiredSkills",
  items: readonly (string | null | undefined)[],
  state: FieldState = "confirmed",
): void {
  const cleaned = items.map((v) => (v ? cleanText(v) : "")).filter(Boolean);
  if (!cleaned.length) return;
  job[field] = [...new Set(cleaned)];
  setFieldState(job, field, state);
}

export function applyRemoteArrangement(
  job: JobOpportunity,
  raw: string | null | undefined,
  state: FieldState = "confirmed",
): void {
  if (!raw) return;
  const norm = cleanText(raw).toLowerCase();
  if (norm === "remote") {
    job.remoteEligible = true;
    setFieldState(job, "remoteEligible", state);
  } else if (
    norm === "hybrid" ||
    norm === "on-site" ||
    norm === "onsite" ||
    norm === "in_person"
  ) {
    job.remoteEligible = false;
    setFieldState(job, "remoteEligible", state);
  }
}

export function applySalaryRange(
  job: JobOpportunity,
  range: {
    min: number | null;
    max: number | null;
    currency: string | null;
    periodRaw?: string | null;
    periodFixed?: NonNullable<JobOpportunity["salary"]>["period"];
  },
  state: FieldState = "confirmed",
): boolean {
  const { min, max } = range;
  if (min === null && max === null) return false;
  if (min !== null && max !== null && min > max) return false;
  const period =
    range.periodFixed !== undefined
      ? range.periodFixed
      : normalizeSalaryPeriod(range.periodRaw);
  job.salary = { min, max, currency: range.currency, period };
  setFieldState(job, "salary", state);
  return true;
}

export function applyUpdatedTimestamp(
  job: JobOpportunity,
  raw: string | null | undefined,
  state: FieldState = "confirmed",
): void {
  const updated = normalizeIsoTimestamp(raw);
  if (!updated) return;
  job.updatedAt = updated.timestamp;
  setFieldState(job, "updatedAt", state);
}

export function isValidLimitAndCursor(ctx: ProviderContext): boolean {
  if (!Number.isSafeInteger(ctx.limit) || ctx.limit < 1) return false;
  return ctx.cursor === null || Boolean(ctx.cursor.trim());
}

export async function prepareKeyedSearch(
  provider: string,
  envNames: readonly string[],
  ctx: ProviderContext,
  deps: ProviderRuntimeDependencies,
  page: ProviderSearchResult,
): Promise<string | null> {
  if (!isValidLimitAndCursor(ctx)) {
    fail(page, provider, "invalid-request");
    return null;
  }
  if (ctx.signal.aborted) {
    fail(page, provider, "cancelled");
    return null;
  }
  const key = await resolveApiKey(deps, envNames);
  if (!key) {
    fail(page, provider, "unauthorized");
    return null;
  }
  return key;
}

export function applyEmploymentType(
  job: JobOpportunity,
  raw: string | null | undefined,
  normalize: (
    v: string | null | undefined,
  ) => NonNullable<JobOpportunity["employmentTypes"]>[number] | null,
  state: FieldState = "confirmed",
): void {
  const emp = normalize(raw);
  if (!emp) return;
  job.employmentTypes = [emp];
  setFieldState(job, "employmentTypes", state);
}

export function appendSafeOpportunity(
  page: ProviderSearchResult,
  provider: string,
  job: JobOpportunity,
  secret: string | null,
  limit: number,
): boolean {
  if (secret && containsSecret(job, secret)) {
    fail(page, provider, "invalid-response");
    return false;
  }
  page.opportunities.push(job);
  return page.opportunities.length >= limit;
}

export function collectMappedOpportunities(params: {
  rows: readonly unknown[];
  mapRow: (raw: unknown) => JobOpportunity | null;
  provider: string;
  secret: string | null;
  limit: number;
  page: ProviderSearchResult;
}): void {
  for (const raw of params.rows) {
    const job = params.mapRow(raw);
    if (!job) {
      fail(params.page, params.provider, "invalid-response");
      continue;
    }
    if (
      appendSafeOpportunity(
        params.page,
        params.provider,
        job,
        params.secret,
        params.limit,
      )
    ) {
      break;
    }
  }
}
