import {
  attachSearchableContent,
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  isValidIsoCalendarDate,
  type FieldState,
  type JobOpportunity,
} from "@workspace/core";

export function cleanText(raw: string) {
  // Provider text is display data. Strip terminal controls and normalize whitespace.
  return raw
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

const REQUISITION_SENTINELS = new Set([
  "n/a",
  "na",
  "none",
  "null",
  "undefined",
  "unknown",
  "tbd",
  "pending",
]);

export function cleanRequisitionId(
  raw: string | null | undefined,
): string | undefined {
  if (!raw) return undefined;
  const cleaned = cleanText(raw).normalize("NFKC");
  if (!cleaned || cleaned.length > 128 || !/[\p{L}\p{N}]/u.test(cleaned)) {
    return undefined;
  }
  return REQUISITION_SENTINELS.has(cleaned.toLowerCase()) ? undefined : cleaned;
}

export function plainText(html: string) {
  const entities: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  const decode = (value: string) =>
    value.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, (_, name: string) =>
      name === "#39" ? "'" : entities[name.toLowerCase()]!,
    );
  return cleanText(decode(decode(html)).replace(/<[^<>]*>/g, " "));
}

const TRACKING_QUERY_PARAMS =
  /^(?:utm_[a-z0-9_]+|gclid|fbclid|msclkid|mc_cid|mc_eid|ref|ref_src|trk|trkinfo|lever-origin|lever-source|gh_src|iis|iisn|_ga|_gl)$/i;

export function publicUrl(raw: string) {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    return null;
  }
  url.hash = "";
  for (const key of new URLSearchParams(url.search).keys()) {
    if (TRACKING_QUERY_PARAMS.test(key)) url.searchParams.delete(key);
  }
  return url;
}

export function opportunity(
  title: string,
  source: JobOpportunity["sources"][number],
): JobOpportunity {
  return {
    title,
    company: null,
    excerpt: null,
    locations: null,
    remoteEligible: null,
    geoRestrictions: null,
    employmentTypes: null,
    salary: null,
    requiredSkills: null,
    publishedAt: null,
    updatedAt: null,
    applicationUrl: null,
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: null,
    language: null,
    sources: [source],
  };
}

export function setFieldState(
  job: JobOpportunity,
  field: string,
  state: FieldState,
) {
  if (!job.fieldStates) job.fieldStates = {};
  job.fieldStates[field] = state;
}

export type PorosEmploymentType = NonNullable<
  JobOpportunity["employmentTypes"]
>[number];

const EMPLOYMENT_TYPE_MAP: Record<string, PorosEmploymentType> = {
  "full-time": "full-time",
  fulltime: "full-time",
  "part-time": "part-time",
  parttime: "part-time",
  contract: "contract",
  contractor: "contract",
  freelance: "freelance",
  freelancer: "freelance",
  "contract-to-hire": "contract-to-hire",
  "paid-open-source": "paid-open-source",
};

export function normalizeEmploymentType(
  raw: string | null | undefined,
): PorosEmploymentType | null {
  if (!raw) return null;
  const key = cleanText(raw)
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
  return EMPLOYMENT_TYPE_MAP[key] ?? null;
}

export type PorosSalaryPeriod = NonNullable<
  NonNullable<JobOpportunity["salary"]>["period"]
>;

const SALARY_PERIOD_MAP: Record<string, PorosSalaryPeriod> = {
  year: "year",
  yearly: "year",
  annual: "year",
  annually: "year",
  yr: "year",
  annum: "year",
  pa: "year",
  month: "month",
  monthly: "month",
  mo: "month",
  week: "week",
  weekly: "week",
  wk: "week",
  day: "day",
  daily: "day",
  "per-diem": "day",
  hour: "hour",
  hourly: "hour",
  hr: "hour",
};

export function normalizeSalaryPeriod(
  raw: string | null | undefined,
): PorosSalaryPeriod | null {
  if (!raw) return null;
  return SALARY_PERIOD_MAP[cleanText(raw).toLowerCase()] ?? null;
}

const ISO_DATETIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function normalizeIsoTimestamp(
  raw: string | null | undefined,
): { timestamp: string; dateOnly: boolean } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!isValidIsoCalendarDate(trimmed)) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const iso = trimmed + "T00:00:00Z";
    return Number.isFinite(Date.parse(iso))
      ? { timestamp: iso, dateOnly: true }
      : null;
  }
  return ISO_DATETIME.test(trimmed) && Number.isFinite(Date.parse(trimmed))
    ? { timestamp: trimmed, dateOnly: false }
    : null;
}

export function applyDescriptionContent(
  job: JobOpportunity,
  description: string,
): void {
  if (!description) return;
  job.excerpt = description.slice(0, 2000) || null;
  attachSearchableContent(job, description);
}

export function applyNormalizedPublishedAt(
  job: JobOpportunity,
  raw: string | null | undefined,
  state: FieldState = "confirmed",
): void {
  const parsed = normalizeIsoTimestamp(raw);
  if (!parsed) return;
  job.publishedAt = parsed.timestamp;
  setFieldState(job, "publishedAt", state);
  if (parsed.dateOnly && raw) {
    const dateStr = raw.trim();
    const win = createDateOnlyPublicationWindow(dateStr);
    if (win) job.publishedWindow = win;
    job.sources[0]?.evidence.push({
      field: "publishedAt",
      excerpt: dateStr,
      status: state,
    });
  } else {
    job.publishedWindow = createExactPublicationWindow(parsed.timestamp);
  }
}
