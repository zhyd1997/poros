import type { JobOpportunity } from "../result.js";
import { compatible } from "./compatibility.js";
import {
  identityOf,
  legacyUrl,
  postingKey,
  requisitionIdentity,
  type Identity,
  type UrlCache,
} from "./identity.js";
import { mergeJobs } from "./reconciliation.js";

type Group = Identity[];
const STAGES = ["posting", "url", "requisition"] as const;
type Stage = (typeof STAGES)[number];

function compatibleGroups(left: Group, right: Group): boolean {
  return left.every((a) => right.every((b) => compatible(a, b)));
}

// A chain of compatible edges does not imply compatible endpoints. Accept the
// whole component only when every group can coexist, including indirect peers.
function canCombine(
  component: Group[],
  stage: Stage,
  byKey: Map<string, Set<Group>>,
): boolean {
  for (let i = 1; i < component.length; i++) {
    for (let j = 0; j < i; j++) {
      if (
        unresolvedDispute(component[i]!, component[j]!, stage, byKey) ||
        !compatibleGroups(component[i]!, component[j]!)
      )
        return false;
    }
  }
  return true;
}

function indexGroups(groups: Group[], stage: Stage | "legacy") {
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

function bothDisputed(left: Group, right: Group, key: string) {
  return (
    left.some((r) => r.disputed.has(key)) &&
    right.some((r) => r.disputed.has(key))
  );
}

// An intermediary cannot settle an old dispute between two lossy summaries.
// A different, independently shared key at this stage can still link them.
function unresolvedDispute(
  left: Group,
  right: Group,
  stage: Stage,
  byKey: Map<string, Set<Group>>,
) {
  if (!left.some((r) => r.disputed.size) || !right.some((r) => r.disputed.size))
    return false;
  let disputed = false;
  for (const record of left) {
    for (const key of record[stage]) {
      if (!byKey.get(key)!.has(right)) continue;
      if (!bothDisputed(left, right, key)) return false;
      disputed = true;
    }
  }
  return disputed;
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
        if (bothDisputed(current, other, key)) continue;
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
    if (component.length < 2 || !canCombine(component, stage, byKey)) continue;
    const joined = component.flat();
    for (const group of component) combined.set(group, joined);
  }
  // Preserve first occurrence for callers, even when a component was rejected.
  return [...new Set(groups.map((group) => combined.get(group) ?? group))];
}

// Reconciliation can discard titles, locations and alternate URLs. Remember
// disputes before that loss, but only mark keys still present on the output.
function disputedKeys(groups: Group[]) {
  const disputed = new Set<string>();
  for (const stage of [...STAGES, "legacy"] as const) {
    for (const [key, owners] of indexGroups(groups, stage)) {
      if (owners.size > 1) disputed.add(key);
    }
  }
  for (const group of groups) {
    for (const record of group)
      for (const key of record.disputed) disputed.add(key);
  }
  return disputed;
}

function markUrlDisputes(
  job: JobOpportunity,
  urls: UrlCache,
  contested: (key: string | null | undefined) => boolean,
) {
  const application =
    job.applicationUrl && urls.get(job.applicationUrl)?.posting;
  const links = job.sources.map((s) => urls.get(s.url)?.posting);
  if (application) links.push(application);
  // Only guard a legacy ID collision if no posting URL survived.
  if (!links.some(Boolean)) {
    if (contested(legacyUrl(job, urls)))
      (job.disputedIdentities ??= []).push("url");
    return;
  }
  if (links.every((k) => !k || contested(k))) {
    (job.disputedIdentities ??= []).push("url");
    return;
  }
  if (contested(application)) job.applicationUrlDisputed = true;
  for (const source of job.sources) {
    if (contested(urls.get(source.url)?.posting)) source.urlDisputed = true;
  }
}

function markDisputes(
  job: JobOpportunity,
  group: Group,
  disputed: Set<string>,
  urls: UrlCache,
) {
  delete job.disputedIdentities;
  delete job.applicationUrlDisputed;
  if (!disputed.size) return;
  const contested = (key: string | null | undefined) =>
    !!key && disputed.has(key);
  // Keep the short legacy representation for wholly disputed identities.
  // Mixed summaries need flags on individual links and posting IDs.
  const postings = group.flatMap((r) => r.posting);
  if (postings.length && postings.every(contested)) {
    job.disputedIdentities = ["posting"];
  } else {
    for (const source of job.sources) {
      if (contested(postingKey(source))) source.postingIdDisputed = true;
    }
  }
  markUrlDisputes(job, urls, contested);
  // Reconciliation may remove the confirmed employer that scoped this key.
  if (
    group.some((r) => r.requisition.length) &&
    contested(requisitionIdentity(job).key)
  )
    (job.disputedIdentities ??= []).push("requisition");
}

export function deduplicateJobs(
  jobs: JobOpportunity[],
  referenceMs?: number,
): JobOpportunity[] {
  // Stronger matches become indivisible. Never derive new keys from reconciled
  // fields during a stage or use input order to pick between conflicting peers.
  const urls: UrlCache = new Map();
  let groups = jobs.map((job) => [identityOf(job, urls)]);
  for (const stage of STAGES) {
    groups = resolveStage(groups, stage);
  }
  const disputed = disputedKeys(groups);
  return groups.map((group) => {
    const job = mergeJobs(
      group.map((r) => r.job),
      urls,
      disputed,
      referenceMs,
    );
    markDisputes(job, group, disputed, urls);
    return job;
  });
}
