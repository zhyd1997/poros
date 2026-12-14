import type { JobOpportunity } from "../result.js";
import { compatible } from "./compatibility.js";
import { identities } from "./identity.js";
import { mergeJobs } from "./reconciliation.js";

function canCombineMatches(matches: readonly JobOpportunity[][]): boolean {
  return matches.every((group, i) =>
    matches
      .slice(i + 1)
      .every((other) =>
        group.every((a) => other.every((b) => compatible(a, b))),
      ),
  );
}

function mergeGroupIntoTarget(
  target: JobOpportunity[],
  others: readonly JobOpportunity[][],
  groups: Set<JobOpportunity[]>,
  byKey: Map<string, Set<JobOpportunity[]>>,
): void {
  for (const other of others) {
    groups.delete(other);
    for (const item of other) {
      target.push(item);
      for (const key of identities(item)) {
        byKey.get(key)?.delete(other);
        byKey.get(key)?.add(target);
      }
    }
  }
}

export function deduplicateJobs(
  jobs: JobOpportunity[],
  referenceMs?: number,
): JobOpportunity[] {
  const groups = new Set<JobOpportunity[]>();
  const byKey = new Map<string, Set<JobOpportunity[]>>();

  for (const job of jobs) {
    const keys = identities(job);
    const candidates = new Set(
      keys.flatMap((key) => [...(byKey.get(key) ?? [])]),
    );
    const matches = [...candidates].filter((group) =>
      group.every((other) => compatible(job, other)),
    );
    // Avoid using an ambiguous posting to bridge conflicting requisitions.
    const combine = canCombineMatches(matches);
    const group = combine && matches.length ? matches[0]! : [];
    if (combine) {
      mergeGroupIntoTarget(group, matches.slice(1), groups, byKey);
    }
    group.push(job);
    groups.add(group);
    for (const key of keys) {
      if (!byKey.has(key)) byKey.set(key, new Set());
      byKey.get(key)!.add(group);
    }
  }
  return [...groups].map((group) => mergeJobs(group, referenceMs));
}
