import type { FieldState, JobOpportunity } from "../result.js";
import type { UrlCache } from "./identity.js";
import { valueSignature } from "./compatibility.js";
import type { EvidenceCollector } from "./evidence.js";
import {
  compare,
  fieldStateOf,
  hasKnownValue,
  normalize,
  normalizeCompany,
} from "./shared.js";

export interface Observation<T> {
  recordIndex: number;
  value: T;
  state: "confirmed" | "inferred";
  record: JobOpportunity;
}

export function collectObservations<K extends keyof JobOpportunity>(
  records: readonly JobOpportunity[],
  key: K,
): {
  observations: Observation<NonNullable<JobOpportunity[K]>>[];
  anyConflicting: boolean;
} {
  const observations: Observation<NonNullable<JobOpportunity[K]>>[] = [];
  let anyConflicting = false;
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    const state = fieldStateOf(record, key);
    if (state === "conflicting") {
      anyConflicting = true;
      continue;
    }
    const value = record[key];
    if (
      (state === "confirmed" || state === "inferred") &&
      hasKnownValue(value)
    ) {
      observations.push({
        recordIndex: i,
        value: value as NonNullable<JobOpportunity[K]>,
        state,
        record,
      });
    }
  }
  return { observations, anyConflicting };
}

function addSkillObservation(
  canonicalByLower: Map<string, { label: string; confirmed: boolean }>,
  obs: Observation<string[]>,
): void {
  const isConfirmed = obs.state === "confirmed";
  for (const skill of obs.value) {
    const key = normalize(skill);
    if (!key) continue;
    const existing = canonicalByLower.get(key);
    if (!existing || (!existing.confirmed && isConfirmed)) {
      canonicalByLower.set(key, { label: skill, confirmed: isConfirmed });
    }
  }
}

export function reconcileSkills(
  records: readonly JobOpportunity[],
  job: JobOpportunity,
  mergedStates: Record<string, FieldState>,
): void {
  const { observations } = collectObservations(records, "requiredSkills");
  if (observations.length === 0) {
    job.requiredSkills = null;
    return;
  }
  const canonicalByLower = new Map<
    string,
    { label: string; confirmed: boolean }
  >();
  // Confirmed skills first so confirmed casing wins.
  const ordered = [...observations].sort(
    (a, b) =>
      (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
      a.recordIndex - b.recordIndex,
  );
  for (const obs of ordered) {
    addSkillObservation(canonicalByLower, obs);
  }
  const mergedSkills = [...canonicalByLower.values()].map((e) => e.label);
  job.requiredSkills = mergedSkills.length ? mergedSkills : null;
  if (job.requiredSkills) {
    mergedStates.requiredSkills = observations.some(
      (o) => o.state === "confirmed",
    )
      ? "confirmed"
      : "inferred";
  }
}

export function reconcileExcerpt(
  records: readonly JobOpportunity[],
  job: JobOpportunity,
): void {
  const excerpts = records
    .map((r, i) => ({
      text: r.excerpt,
      state: fieldStateOf(r, "excerpt"),
      recordIndex: i,
    }))
    .filter(
      (e): e is { text: string; state: FieldState; recordIndex: number } =>
        typeof e.text === "string" && e.text.trim().length > 0,
    );
  if (excerpts.length === 0) {
    job.excerpt = null;
    return;
  }
  excerpts.sort(
    (a, b) =>
      b.text.trim().length - a.text.trim().length ||
      (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
      compare(a.text, b.text),
  );
  job.excerpt = excerpts[0]!.text;
}

export function reconcileApplicationUrl(
  records: readonly JobOpportunity[],
  job: JobOpportunity,
  urls: UrlCache,
  disputed: ReadonlySet<string>,
): void {
  let best: string | null = null;
  let priority = -1;
  for (const { applicationUrl } of records) {
    if (!applicationUrl) continue;
    const posting = urls.get(applicationUrl)?.posting;
    const rank = posting ? (disputed.has(posting) ? 1 : 2) : 0;
    if (
      rank > priority ||
      (rank === priority && best && applicationUrl < best)
    ) {
      best = applicationUrl;
      priority = rank;
    }
  }
  job.applicationUrl = best;
}

export function reconcileUpdatedAt(
  records: readonly JobOpportunity[],
  job: JobOpportunity,
  mergedStates: Record<string, FieldState>,
  evidence: EvidenceCollector,
): void {
  const { observations } = collectObservations(records, "updatedAt");
  if (observations.length === 0) {
    job.updatedAt = null;
    return;
  }
  const confirmed = observations.filter((o) => o.state === "confirmed");
  const pool = confirmed.length ? confirmed : observations;
  const sorted = [...pool].sort(
    (a, b) =>
      Date.parse(b.value) - Date.parse(a.value) || compare(a.value, b.value),
  );
  const latest = sorted[0]!;
  job.updatedAt = latest.value;
  mergedStates.updatedAt = latest.state;
  const latestMs = Date.parse(latest.value);
  for (const obs of observations) {
    if (Date.parse(obs.value) !== latestMs) {
      evidence.add(obs.recordIndex, "updatedAt", obs.value, obs.state);
    }
  }
}

export function exactReconcile<T>(obs: Observation<T>[]): T | null {
  const sigs = new Set(obs.map((o) => valueSignature(o.value)));
  if (sigs.size > 1) return null;
  const sorted = [...obs].sort(
    (a, b) =>
      (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
      a.recordIndex - b.recordIndex,
  );
  return sorted[0]!.value;
}

export function reconcileCompanyObs(obs: Observation<string>[]): string | null {
  const norms = new Set(obs.map((o) => normalizeCompany(o.value)));
  if (norms.size > 1) return null;
  const sorted = [...obs].sort(
    (a, b) =>
      (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
      b.value.length - a.value.length ||
      compare(a.value, b.value),
  );
  return sorted[0]!.value;
}
