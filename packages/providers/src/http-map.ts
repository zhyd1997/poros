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
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    return null;
  url.hash = "";
  for (const key of new URLSearchParams(url.search).keys()) {
    if (TRACKING_QUERY_PARAMS.test(key)) url.searchParams.delete(key);
  }
  return url;
}

export type MappedEvidence = {
  field: string;
  excerpt: string;
  status?: "confirmed" | "inferred" | "unknown" | "conflicting";
};

export function discoveredAtEvidence(
  discoveredAt: string | null | undefined,
): MappedEvidence[] {
  if (!discoveredAt) return [];
  const excerpt = cleanText(discoveredAt);
  if (!excerpt) return [];
  return [{ field: "discovered_at", excerpt, status: "confirmed" }];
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

export function normalizeEmploymentType(
  raw: string | null | undefined,
): PorosEmploymentType | null {
  if (!raw) return null;
  const key = cleanText(raw)
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
  if (key === "full-time" || key === "fulltime") return "full-time";
  if (key === "part-time" || key === "parttime") return "part-time";
  if (key === "contract" || key === "contractor") return "contract";
  if (key === "freelance" || key === "freelancer") return "freelance";
  if (key === "contract-to-hire") return "contract-to-hire";
  if (key === "paid-open-source") return "paid-open-source";
  return null;
}

export type PorosSalaryPeriod = NonNullable<
  NonNullable<JobOpportunity["salary"]>["period"]
>;

export function normalizeSalaryPeriod(
  raw: string | null | undefined,
): PorosSalaryPeriod | null {
  if (!raw) return null;
  const key = cleanText(raw).toLowerCase();
  if (["year", "yearly", "annual", "annually", "yr", "pa"].includes(key))
    return "year";
  if (["month", "monthly", "mo"].includes(key)) return "month";
  if (["week", "weekly", "wk"].includes(key)) return "week";
  if (["day", "daily", "per-diem"].includes(key)) return "day";
  if (["hour", "hourly", "hr"].includes(key)) return "hour";
  return null;
}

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
  if (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      trimmed,
    ) &&
    Number.isFinite(Date.parse(trimmed))
  ) {
    return { timestamp: trimmed, dateOnly: false };
  }
  return null;
}

/**
 * Populate `excerpt` (capped for display) and attach bounded internal
 * searchable content so keyword matching and relevance scoring can search
 * beyond the truncated display excerpt without exposing raw full text in JSON.
 */
export function applyDescriptionContent(
  job: JobOpportunity,
  description: string,
): void {
  if (!description) return;
  job.excerpt = description.slice(0, 2000) || null;
  attachSearchableContent(job, description);
}

/**
 * Normalize a publication timestamp while preserving date-only precision via
 * `publishedWindow` and original evidence rather than inventing midnight UTC.
 */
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
