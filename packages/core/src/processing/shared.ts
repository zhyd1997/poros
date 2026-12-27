import type { FieldState, JobOpportunity } from "../result.js";
import { canonicalGeoToken, splitGeoSegments } from "../geography.js";

const COMPANY_SUFFIX_TOKENS = new Set([
  "inc",
  "inc.",
  "incorporated",
  "llc",
  "l.l.c",
  "l.l.c.",
  "ltd",
  "ltd.",
  "limited",
  "corp",
  "corp.",
  "corporation",
  "co",
  "co.",
  "company",
  "gmbh",
  "plc",
  "sas",
  "s.a.s",
  "s.a.s.",
  "b.v",
  "b.v.",
  "bv",
  "ag",
  "s.r.l",
  "s.r.l.",
]);

export const normalize = (text: string): string =>
  text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

export const compare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

const NON_IDENTIFIER_REQUISITION_VALUES = new Set([
  "n/a",
  "na",
  "none",
  "null",
  "undefined",
  "unknown",
  "tbd",
  "pending",
]);

const PLACEHOLDER_COMPANY_NAMES = new Set([
  "anonymous",
  "client",
  "confidential",
  "employer",
  "hiring",
  "hiring company",
  "multiple",
  "n/a",
  "na",
  "none",
  "null",
  "undefined",
  "private",
  "stealth",
  "stealth mode",
  "stealth startup",
  "tbd",
  "undisclosed",
  "unknown",
  "various",
]);

function stripTrailingDotsAndCommas(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== 46 && code !== 44) break;
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

const PTY_TOKENS = new Set(["pty", "pty."]);
const LTD_TOKENS = new Set(["ltd", "ltd."]);

function trailingCompanySuffixWidth(
  tokens: string[],
  end: number,
  minLength: number,
): number {
  const last = tokens[end - 1] ?? "";
  if (
    end - 2 >= minLength &&
    LTD_TOKENS.has(last) &&
    PTY_TOKENS.has(tokens[end - 2] ?? "")
  ) {
    return 2;
  }
  return COMPANY_SUFFIX_TOKENS.has(last) ? 1 : 0;
}

function stripCompanySuffixes(
  normalized: string,
  allowStripAll: boolean,
): string {
  if (!normalized) return "";
  const tokens = normalized.split(" ");
  let end = tokens.length;
  const minLength = allowStripAll ? 0 : 1;
  while (end > minLength) {
    const width = trailingCompanySuffixWidth(tokens, end, minLength);
    if (width === 0) break;
    end -= width;
    const prior = end > 0 ? tokens[end - 1] : undefined;
    if (prior?.endsWith(",")) {
      tokens[end - 1] = prior.slice(0, -1);
    }
  }
  return stripTrailingDotsAndCommas(tokens.slice(0, end).join(" ")).trim();
}

export function normalizeCompany(name: string): string {
  const normalized = normalize(name);
  const base = stripCompanySuffixes(normalized, false);
  return base || normalized;
}

/**
 * Conservatively normalize an employer requisition identifier, preserving
 * meaningful punctuation and leading zeros while rejecting empty, oversized,
 * control-character, punctuation-only, or placeholder values.
 */
export function normalizeEmployerRequisitionId(raw: unknown): string | null {
  // Check before trimming or collapsing whitespace, including tabs and newlines.
  if (typeof raw !== "string" || /\p{Cc}/u.test(raw)) return null;
  if (raw.trim().length > 128) return null;
  const cleaned = raw.normalize("NFKC").trim().replace(/\s+/g, " ");
  if (!cleaned || cleaned.length > 128) {
    return null;
  }
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return null;
  if (NON_IDENTIFIER_REQUISITION_VALUES.has(cleaned.toLowerCase())) {
    return null;
  }
  return cleaned;
}

export function canonicalRequisitionToken(
  raw: string | null | undefined,
): string | null {
  const cleaned = normalizeEmployerRequisitionId(raw);
  return cleaned ? cleaned.toLowerCase() : null;
}

/**
 * Derive a conservative employer identity scope only when `job.company` is
 * confirmed and maps to a non-empty, non-placeholder organization name.
 */
export function canonicalEmployerScope(job: JobOpportunity): string | null {
  if (!job.company || fieldStateOf(job, "company") !== "confirmed") {
    return null;
  }
  const base = stripCompanySuffixes(normalize(job.company), true);
  if (!base || PLACEHOLDER_COMPANY_NAMES.has(base)) return null;
  const alnumCount = (base.match(/[\p{L}\p{N}]/gu) ?? []).length;
  const hasHan = /\p{Script=Han}/u.test(base);
  if (alnumCount === 0 || (alnumCount < 2 && !hasHan)) return null;
  return base;
}

export function canonicalLocationTokens(loc: string): string[] {
  return normalize(loc)
    .split(/[,/|;()·•-]+/)
    .map((token) => canonicalGeoToken(token).toLowerCase())
    .filter(Boolean);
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
