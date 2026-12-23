import type { FieldState, JobOpportunity } from "../result.js";
import { canonicalGeoToken, splitGeoSegments } from "../geography.js";

const COMPANY_SUFFIX_PATTERN =
  /(?:,?\s+(?:inc\.?|incorporated|llc|l\.l\.c\.?|ltd\.?|limited|corp\.?|corporation|co\.?|company|gmbh|plc|sas|s\.a\.s\.?|b\.v\.?|bv|pty\.?\s+ltd\.?|ag|s\.r\.l\.?))+$/i;

export const normalize = (text: string): string =>
  text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

export const compare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

export function normalizeCompany(name: string): string {
  const base = normalize(name)
    .replace(COMPANY_SUFFIX_PATTERN, "")
    .replace(/[.,]+$/, "")
    .trim();
  return base || normalize(name);
}

export function canonicalLocationToken(token: string): string {
  return canonicalGeoToken(token).toLowerCase();
}

function locationSegments(value: string): string[] {
  return splitGeoSegments(value);
}

export function segmentOverlap(
  wanted: string[],
  actual: string[] | null,
): number {
  if (!actual?.length) return 0;
  const available = new Set(actual.flatMap(locationSegments));
  return [...new Set(wanted.map(normalize))].filter((value) => {
    if (available.has(value)) return true;
    const canon = canonicalGeoToken(value);
    return available.has(canon) || available.has(canon.toLowerCase());
  }).length;
}

export function overlap(wanted: string[], actual: string[] | null): number {
  const available = new Set(actual?.map(normalize));
  return [...new Set(wanted.map(normalize))].filter((value) =>
    available.has(value),
  ).length;
}

export function languageMatches(wanted: string, actual: string): boolean {
  const target = normalize(wanted);
  const candidate = normalize(actual);
  return candidate === target || candidate.startsWith(target + "-");
}

export function hasKnownValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * Determine the effective epistemic state of a field on a JobOpportunity.
 * Backward-compatible semantics when `fieldStates` omits a key:
 * - non-null (and non-empty array) -> `"confirmed"`
 * - null, undefined, or empty array -> `"unknown"`
 * Explicit `"unknown"` or `"conflicting"` states are always respected and never
 * upgraded to `"confirmed"` even if a value is present.
 */
export function fieldStateOf(job: JobOpportunity, key: string): FieldState {
  const value = job[key as keyof JobOpportunity];
  const explicit = job.fieldStates?.[key];
  if (explicit === "unknown" || explicit === "conflicting") return explicit;
  if (
    key === "publishedAt" &&
    explicit === "inferred" &&
    job.publishedWindow?.precision === "date-only"
  )
    return explicit;
  if (!hasKnownValue(value)) return "unknown";
  return explicit ?? "confirmed";
}

function classifyEvidenceStatus(ev: {
  excerpt: string;
  status?: FieldState;
}): FieldState | null {
  if (ev.excerpt === "uncertain" || ev.status === "unknown") return "unknown";
  if (ev.status === "conflicting") return "conflicting";
  if (ev.status === "inferred") return "inferred";
  if (ev.status === "confirmed") return "confirmed";
  return null;
}

export function effectiveCandidateClassificationState(
  job: JobOpportunity,
): FieldState | null {
  const explicit = job.fieldStates?.candidateClassification;
  if (explicit) return explicit;
  const seen = new Set<FieldState>();
  for (const source of job.sources) {
    for (const ev of source.evidence) {
      if (ev.field !== "candidate_kind") continue;
      const state = classifyEvidenceStatus(ev);
      if (state) seen.add(state);
    }
  }
  for (const state of [
    "confirmed",
    "inferred",
    "conflicting",
    "unknown",
  ] as const) {
    if (seen.has(state)) return state;
  }
  return null;
}
