import type { Identity } from "./identity.js";
import type { JobOpportunity } from "../result.js";
import { canonicalLocationTokens, compare, normalize } from "./shared.js";

export type Salary = NonNullable<JobOpportunity["salary"]>;

function locationSubsumes(
  specific: Set<string>,
  general: Set<string>,
): boolean {
  if (!general.size || general.size > specific.size) return false;
  for (const token of general) if (!specific.has(token)) return false;
  return true;
}

function areLocationSetsCompatible(
  left: Set<string>[],
  right: Set<string>[],
): boolean {
  return left.some((a) =>
    right.some((b) => locationSubsumes(a, b) || locationSubsumes(b, a)),
  );
}

export function reconcileLocations(sets: string[][]): string[] | null {
  // Every pair of observations must have at least one compatible location.
  const locations = new Map<string, Set<string>>();
  const observations = sets.map((set) =>
    set.map((loc) => {
      if (!locations.has(loc))
        locations.set(loc, new Set(canonicalLocationTokens(loc)));
      return locations.get(loc)!;
    }),
  );
  for (let i = 0; i < observations.length; i++) {
    for (let j = 0; j < i; j++) {
      if (!areLocationSetsCompatible(observations[i]!, observations[j]!))
        return null;
    }
  }
  // Keep the most specific canonical representations (drop entries subsumed by a more specific one).
  const sorted = [...locations.keys()].sort(
    (a, b) =>
      canonicalLocationTokens(b).length - canonicalLocationTokens(a).length ||
      b.length - a.length ||
      compare(normalize(a), normalize(b)),
  );
  const kept: string[] = [];
  for (const candidate of sorted) {
    if (
      kept.some((existing) =>
        locationSubsumes(locations.get(existing)!, locations.get(candidate)!),
      )
    ) {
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

function comparePostings(left: Identity, right: Identity) {
  if (!left.postings || !right.postings) return "conflict";
  let shared = false;
  for (const [provider, id] of left.postings) {
    const other = right.postings.get(provider);
    if (other === undefined) continue;
    if (other !== id) return "conflict";
    shared = true;
  }
  return shared ? "shared" : "unrelated";
}

function hasLocationIncompatibility(left: Identity, right: Identity): boolean {
  const leftConflicting = left.job.fieldStates?.locations === "conflicting";
  const rightConflicting = right.job.fieldStates?.locations === "conflicting";
  if (leftConflicting && (right.locations?.length || rightConflicting)) {
    return true;
  }
  if (rightConflicting && left.locations?.length) {
    return true;
  }
  return Boolean(
    left.locations?.length &&
    right.locations?.length &&
    !areLocationSetsCompatible(left.locations, right.locations),
  );
}

export function compatible(left: Identity, right: Identity): boolean {
  if (left.company && right.company && left.company !== right.company)
    return false;
  const postings = comparePostings(left, right);
  if (postings === "conflict") return false;
  if (left.tokens.length > 1 || right.tokens.length > 1) return false;
  if (
    left.tokens.length &&
    right.tokens.length &&
    left.tokens[0] !== right.tokens[0]
  )
    return false;
  if (postings === "shared") return true;
  return left.title === right.title && !hasLocationIncompatibility(left, right);
}
