import type { JobOpportunity } from "../result.js";
import {
  canonicalLocationToken,
  canonicalRequisitionToken,
  compare,
  normalize,
  normalizeCompany,
} from "./shared.js";

export type Salary = NonNullable<JobOpportunity["salary"]>;

function canonicalLocationTokens(loc: string): string[] {
  return normalize(loc)
    .split(/[,/|;()·•-]+/)
    .map((p) => canonicalLocationToken(p))
    .filter(Boolean);
}

function locationSubsumes(specific: string, general: string): boolean {
  const specTokens = new Set(canonicalLocationTokens(specific));
  const genTokens = canonicalLocationTokens(general);
  if (!genTokens.length || !specTokens.size) return false;
  return genTokens.every((t) => specTokens.has(t));
}

function areLocationSetsCompatible(left: string[], right: string[]): boolean {
  return left.some((a) =>
    right.some((b) => locationSubsumes(a, b) || locationSubsumes(b, a)),
  );
}

export function reconcileLocations(sets: string[][]): string[] | null {
  // Check pairwise compatibility: every location in each set must be compatible with
  // at least one location in every other set (alias, hierarchical containment, or subset).
  const allEntries: string[] = [];
  for (let i = 0; i < sets.length; i++) {
    const left = sets[i]!;
    for (let j = i + 1; j < sets.length; j++) {
      if (!areLocationSetsCompatible(left, sets[j]!)) return null;
    }
    allEntries.push(...left);
  }
  // Keep the most specific canonical representations (drop entries subsumed by a more specific one).
  const sorted = [...new Set(allEntries)].sort(
    (a, b) =>
      canonicalLocationTokens(b).length - canonicalLocationTokens(a).length ||
      b.length - a.length ||
      compare(normalize(a), normalize(b)),
  );
  const kept: string[] = [];
  for (const candidate of sorted) {
    if (kept.some((existing) => locationSubsumes(existing, candidate))) {
      continue;
    }
    kept.push(candidate);
  }
  return kept.length ? kept : null;
}

type ScalarMergeResult<T> = { ok: true; value: T | null } | { ok: false };

function mergeCompatibleScalar<T>(
  current: T | null,
  next: T | null,
): ScalarMergeResult<T> {
  if (next === null) return { ok: true, value: current };
  if (current !== null && current !== next) return { ok: false };
  return { ok: true, value: next };
}

export function reconcileSalaries(salaries: Salary[]): Salary | null {
  let currency: string | null = null;
  let period: Salary["period"] = null;
  let min: number | null = null;
  let max: number | null = null;

  for (const sal of salaries) {
    const c: ScalarMergeResult<string> = mergeCompatibleScalar(
      currency,
      sal.currency,
    );
    const p: ScalarMergeResult<NonNullable<Salary["period"]>> =
      mergeCompatibleScalar(period, sal.period);
    const lo: ScalarMergeResult<number> = mergeCompatibleScalar(min, sal.min);
    const hi: ScalarMergeResult<number> = mergeCompatibleScalar(max, sal.max);
    if (!c.ok || !p.ok || !lo.ok || !hi.ok) return null;
    currency = c.value;
    period = p.value;
    min = lo.value;
    max = hi.value;
  }
  if (min !== null && max !== null && min > max) return null;
  if (min === null && max === null) return null;
  return { min, max, currency, period };
}

export function valueSignature(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify(
      [...new Set(value.map((v) => normalize(String(v))))].sort(),
    );
  }
  if (typeof value === "string") return JSON.stringify(normalize(value));
  return JSON.stringify(value);
}

function hasConflictingProviderPostingId(
  left: JobOpportunity,
  right: JobOpportunity,
): boolean {
  return left.sources.some((a) =>
    right.sources.some(
      (b) =>
        a.provider === b.provider &&
        a.postingId &&
        b.postingId &&
        a.postingId !== b.postingId,
    ),
  );
}

function sharesProviderPostingId(
  left: JobOpportunity,
  right: JobOpportunity,
): boolean {
  return left.sources.some(
    (a) =>
      a.postingId !== null &&
      right.sources.some(
        (b) => a.provider === b.provider && a.postingId === b.postingId,
      ),
  );
}

function hasLocationIncompatibility(
  left: JobOpportunity,
  right: JobOpportunity,
): boolean {
  const leftConflicting = left.fieldStates?.locations === "conflicting";
  const rightConflicting = right.fieldStates?.locations === "conflicting";
  if (leftConflicting && (right.locations?.length || rightConflicting)) {
    return true;
  }
  if (rightConflicting && left.locations?.length) {
    return true;
  }
  return Boolean(
    left.locations?.length &&
    right.locations?.length &&
    reconcileLocations([left.locations, right.locations]) === null,
  );
}

function collectRequisitionTokens(job: JobOpportunity): Set<string> {
  const tokens = new Set<string>();
  for (const source of job.sources) {
    const token = canonicalRequisitionToken(source.employerRequisitionId);
    if (token) tokens.add(token);
  }
  return tokens;
}

function hasConflictingEmployerRequisitionId(
  left: JobOpportunity,
  right: JobOpportunity,
): boolean {
  const leftTokens = collectRequisitionTokens(left);
  if (leftTokens.size === 0) return false;
  const rightTokens = collectRequisitionTokens(right);
  if (rightTokens.size === 0) return false;
  if (leftTokens.size > 1 || rightTokens.size > 1) return true;
  const [leftOnly] = leftTokens;
  const [rightOnly] = rightTokens;
  return leftOnly !== rightOnly;
}

export function compatible(
  left: JobOpportunity,
  right: JobOpportunity,
): boolean {
  if (
    left.company &&
    right.company &&
    normalizeCompany(left.company) !== normalizeCompany(right.company)
  ) {
    return false;
  }
  if (hasConflictingProviderPostingId(left, right)) return false;
  if (hasConflictingEmployerRequisitionId(left, right)) return false;
  const sameId = sharesProviderPostingId(left, right);
  if (!sameId) {
    if (normalize(left.title) !== normalize(right.title)) return false;
    if (hasLocationIncompatibility(left, right)) return false;
  }
  return true;
}
