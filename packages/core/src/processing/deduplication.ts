import type { JobOpportunity } from "../result.js";
import { compatible } from "./compatibility.js";
import { identityOf, type Identity } from "./identity.js";
import { mergeJobs } from "./reconciliation.js";

type Group = Identity[];
const STAGES = ["posting", "url", "requisition"] as const;
type Stage = (typeof STAGES)[number];

function compatibleGroups(left: Group, right: Group): boolean {
  return left.every((a) => right.every((b) => compatible(a, b)));
}

// A chain of compatible edges does not imply compatible endpoints. Accept the
// whole component only when every group can coexist, including indirect peers.
function canCombine(component: Group[], stage: Stage): boolean {
  for (let i = 1; i < component.length; i++) {
    for (let j = 0; j < i; j++) {
      if (
        bothDisputed(component[i]!, component[j]!, stage) ||
        !compatibleGroups(component[i]!, component[j]!)
      )
        return false;
    }
  }
  return true;
}

function indexGroups(groups: Group[], stage: Stage | "origin") {
  const byKey = new Map<string, Set<Group>>();
  for (const group of groups) {
    for (const record of group) {
      for (const key of record[stage]) {
        if (!byKey.has(key)) byKey.set(key, new Set());
        byKey.get(key)!.add(group);
      }
    }
  }
  return byKey;
}

// Old disputes cannot be settled by comparing two lossy summaries. Fresh
// observations can still establish an independent match.
function bothDisputed(left: Group, right: Group, stage: Stage) {
  return (
    left.some((r) => r.job.disputedIdentities?.includes(stage)) &&
    right.some((r) => r.job.disputedIdentities?.includes(stage))
  );
}

function findComponent(
  first: Group,
  stage: Stage,
  byKey: Map<string, Set<Group>>,
  visited: Set<Group>,
) {
  const component = [first];
  visited.add(first);
  for (const current of component) {
    const keys = new Set(current.flatMap((r) => r[stage]));
    for (const key of keys) {
      for (const other of byKey.get(key)!) {
        if (visited.has(other) || !compatibleGroups(current, other)) continue;
        if (bothDisputed(current, other, stage)) continue;
        visited.add(other);
        component.push(other);
      }
    }
  }
  return component;
}

function resolveStage(groups: Group[], stage: Stage): Group[] {
  const byKey = indexGroups(groups, stage);
  const visited = new Set<Group>();
  const combined = new Map<Group, Group>();
  for (const first of groups) {
    if (visited.has(first)) continue;
    const component = findComponent(first, stage, byKey, visited);
    if (component.length < 2 || !canCombine(component, stage)) continue;
    const joined = component.flat();
    for (const group of component) combined.set(group, joined);
  }
  // Preserve first occurrence for callers, even when a component was rejected.
  return [...new Set(groups.map((group) => combined.get(group) ?? group))];
}

// Reconciliation can discard conflicting titles, locations and alternate URLs.
// Remember disputed evidence before that loss, including across JSON round trips.
function markDisputes(groups: Group[], jobs: JobOpportunity[]) {
  for (const stage of STAGES) {
    // Generic links can also be reused as legacy IDs, but never as merge keys.
    const field = stage === "url" ? "origin" : stage;
    const byKey = indexGroups(groups, field);
    groups.forEach((group, i) => {
      const disputed = group.some(
        (r) =>
          r.job.disputedIdentities?.includes(stage) ||
          r[field].some((key) => byKey.get(key)!.size > 1),
      );
      if (disputed) (jobs[i]!.disputedIdentities ??= []).push(stage);
    });
  }
}

export function deduplicateJobs(
  jobs: JobOpportunity[],
  referenceMs?: number,
): JobOpportunity[] {
  // Stronger matches become indivisible. Never derive new keys from reconciled
  // fields during a stage or use input order to pick between conflicting peers.
  let groups = jobs.map((job) => [identityOf(job)]);
  for (const stage of STAGES) {
    groups = resolveStage(groups, stage);
  }
  const merged = groups.map((group) =>
    mergeJobs(
      group.map((r) => r.job),
      referenceMs,
    ),
  );
  for (const job of merged) delete job.disputedIdentities;
  markDisputes(groups, merged);
  return merged;
}
