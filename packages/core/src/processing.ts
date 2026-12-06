import type {
  FieldState,
  JobOpportunity,
  RankedOpportunity,
} from "./result.js";
import type { RankingCriterion, SearchRequest } from "./request.js";

const normalize = (text: string) =>
  text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const TRACKING_PARAMS =
  /^(?:utm_|gclid$|fbclid$|msclkid$|mc_cid$|mc_eid$|ref$|ref_src$|source$|src$|trk$|trkinfo$|lever-origin$|lever-source$|gh_src$|iis$|iisn$)/i;
const ID_PARAMS = ["gh_jid", "jobId", "job_id", "jk", "ashby_jid"];
const GREENHOUSE_HOSTS = new Set([
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
]);
const UUID_SEGMENT =
  "[a-f\\d]{8}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{12}";
const LEVER_PATH = new RegExp(`^/[\\w-]+/${UUID_SEGMENT}(?:/apply)?$`, "i");
const ASHBY_PATH = new RegExp(
  `^/[\\w-]+/${UUID_SEGMENT}(?:/application)?$`,
  "i",
);

function postingUrl(raw: string) {
  const url = new URL(raw);
  url.hash = "";
  for (const key of new URLSearchParams(url.search).keys()) {
    if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";

  // Canonicalize equivalent Greenhouse board hostnames for cross-provider dedup.
  if (
    GREENHOUSE_HOSTS.has(url.hostname) &&
    /^\/[\w-]+\/jobs\/\d+$/i.test(url.pathname)
  ) {
    url.hostname = "boards.greenhouse.io";
    return url.href;
  }
  if (url.hostname === "jobs.lever.co" && LEVER_PATH.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/apply$/i, "");
    return url.href;
  }
  if (url.hostname === "jobs.ashbyhq.com" && ASHBY_PATH.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/application$/i, "");
    return url.href;
  }
  if (
    url.hostname === "jobs.smartrecruiters.com" &&
    /^\/[\w-]+\/[^/]+$/i.test(url.pathname)
  ) {
    return url.href;
  }
  if (
    url.hostname.endsWith(".myworkdayjobs.com") &&
    /\/job\/[^/]+/i.test(url.pathname)
  ) {
    return url.href;
  }
  const hasIdParam = ID_PARAMS.some((key) => url.searchParams.get(key));
  if (
    /\/(?:apply|search|list|all|openings)$/i.test(url.pathname) &&
    !hasIdParam
  )
    return null;
  // Generic board and application landing pages cannot establish identity.
  if (
    !/\/(?:jobs?|positions?|postings?|openings?|careers|requisitions?|vacancies)\/[^/]+$/i.test(
      url.pathname,
    ) &&
    !hasIdParam
  )
    return null;
  return url.href;
}

function identities(job: JobOpportunity) {
  const ids = job.sources.flatMap((source) =>
    source.postingId === null
      ? []
      : [JSON.stringify([source.provider, source.postingId])],
  );
  const urls = [
    job.applicationUrl,
    ...job.sources.map((source) => source.url),
  ].flatMap((raw) => (raw ? (postingUrl(raw) ?? []) : []));
  return [...new Set([...ids, ...urls])].sort();
}

function locationSegments(value: string): string[] {
  const full = normalize(value);
  const parts = full
    .split(/[,/|;()·•-]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return [...new Set([full, ...parts])];
}

function segmentOverlap(wanted: string[], actual: string[] | null): number {
  if (!actual?.length) return 0;
  const available = new Set(actual.flatMap(locationSegments));
  return [...new Set(wanted.map(normalize))].filter((value) =>
    available.has(value),
  ).length;
}

function overlap(wanted: string[], actual: string[] | null) {
  const available = new Set(actual?.map(normalize));
  return [...new Set(wanted.map(normalize))].filter((value) =>
    available.has(value),
  ).length;
}

function compatible(left: JobOpportunity, right: JobOpportunity) {
  if (
    left.company &&
    right.company &&
    normalize(left.company) !== normalize(right.company)
  )
    return false;
  const sharesPostingId = left.sources.some(
    (a) =>
      a.postingId !== null &&
      right.sources.some(
        (b) => a.provider === b.provider && a.postingId === b.postingId,
      ),
  );
  if (
    !sharesPostingId &&
    (normalize(left.title) !== normalize(right.title) ||
      (left.locations?.length &&
        right.locations?.length &&
        !segmentOverlap(left.locations, right.locations)))
  )
    return false;
  return !left.sources.some((a) =>
    right.sources.some(
      (b) =>
        a.provider === b.provider &&
        a.postingId &&
        b.postingId &&
        a.postingId !== b.postingId,
    ),
  );
}

const CONFLICT_FIELDS = [
  "publishedAt",
  "updatedAt",
  "salary",
  "remoteEligible",
  "geoRestrictions",
  "visaSponsorship",
  "timezones",
  "workingHourOverlap",
  "employmentTypes",
  "locations",
  "language",
  "seniority",
] as const;

function fieldStateOf(job: JobOpportunity, key: string): FieldState {
  const explicit = job.fieldStates?.[key];
  if (explicit) return explicit;
  const value = job[key as keyof JobOpportunity];
  return value === null || value === undefined ? "unknown" : "confirmed";
}

function merge(records: JobOpportunity[]): JobOpportunity {
  const first = records[0]!;
  const job: JobOpportunity = { ...first };
  const mergedStates: Record<string, FieldState> = {};

  for (const record of records) {
    if (record.fieldStates) {
      for (const [field, state] of Object.entries(record.fieldStates)) {
        const current = mergedStates[field];
        if (!current || current === "unknown") mergedStates[field] = state;
        else if (current === "inferred" && state === "confirmed")
          mergedStates[field] = "confirmed";
      }
    }
    for (const key of Object.keys(record) as (keyof JobOpportunity)[]) {
      if (key === "sources" || key === "fieldStates") continue;
      if (job[key] === null && record[key] !== null) {
        Object.assign(job, { [key]: record[key] });
      }
    }
  }
  const conflicts: (typeof CONFLICT_FIELDS)[number][] = [];
  for (const key of CONFLICT_FIELDS) {
    const known = records
      .map((record) => record[key])
      .filter((value) => value !== null);
    const values = new Set(
      known.map((value) =>
        JSON.stringify(
          Array.isArray(value) ? value.map(normalize).sort() : value,
        ),
      ),
    );
    if (values.size > 1) {
      job[key] = null;
      conflicts.push(key);
      mergedStates[key] = "conflicting";
    } else if (known.length > 0 && !mergedStates[key]) {
      const states = records
        .filter((record) => record[key] !== null)
        .map((record) => fieldStateOf(record, key));
      if (states.some((s) => s === "confirmed"))
        mergedStates[key] = "confirmed";
      else if (states.some((s) => s === "inferred"))
        mergedStates[key] = "inferred";
    }
  }
  if (Object.keys(mergedStates).length > 0) job.fieldStates = mergedStates;
  job.sources = [
    ...new Map(
      records
        .flatMap((record) =>
          record.sources.map((source) => {
            if (record.sources.length !== 1 || !conflicts.length) return source;
            const observations = conflicts
              .filter((key) => record[key] !== null)
              .map((field) => ({
                field,
                excerpt: JSON.stringify(record[field]),
                status: "conflicting" as const,
              }));
            return {
              ...source,
              evidence: [...source.evidence, ...observations],
            };
          }),
        )
        .map((source) => [JSON.stringify(source), source]),
    ).values(),
  ];
  return job;
}

function deduplicate(jobs: JobOpportunity[]) {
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
    const combine = matches.every((group, i) =>
      matches
        .slice(i + 1)
        .every((other) =>
          group.every((a) => other.every((b) => compatible(a, b))),
        ),
    );
    const group = combine && matches.length ? matches[0]! : [];
    if (combine)
      for (const other of matches.slice(1)) {
        groups.delete(other);
        for (const item of other) {
          group.push(item);
          for (const key of identities(item)) {
            byKey.get(key)?.delete(other);
            byKey.get(key)?.add(group);
          }
        }
      }
    group.push(job);
    groups.add(group);
    for (const key of keys) {
      if (!byKey.has(key)) byKey.set(key, new Set());
      byKey.get(key)!.add(group);
    }
  }
  return [...groups].map(merge);
}

const WORLDWIDE_GEO = new Set(["worldwide", "global", "anywhere"]);

function geoMatches(wanted: string[], actual: string[] | null): boolean {
  if (!actual?.length) return false;
  const segments = new Set(actual.flatMap(locationSegments));
  for (const token of segments) {
    if (WORLDWIDE_GEO.has(token)) return true;
  }
  return wanted.some((term) => segments.has(normalize(term)));
}

function languageMatches(wanted: string, actual: string): boolean {
  const target = normalize(wanted);
  const candidate = normalize(actual);
  return candidate === target || candidate.startsWith(target + "-");
}

function evaluateFilters(
  job: JobOpportunity,
  filters: NonNullable<SearchRequest["filters"]>,
): {
  pass: boolean;
  matchStatus: "confirmed" | "uncertain";
  uncertainFields: string[];
} {
  const strict = (filters.unknownPolicy ?? "strict") === "strict";
  const uncertainFields: string[] = [];
  const checkUnknown = (field: string) => {
    if (strict) return false;
    uncertainFields.push(field);
    return true;
  };
  const markIfInferred = (field: string, jobField: string) => {
    if (fieldStateOf(job, jobField) === "inferred") uncertainFields.push(field);
  };

  if (filters.remote !== undefined) {
    if (job.remoteEligible === null) {
      if (!checkUnknown("remote"))
        return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else if (filters.remote !== job.remoteEligible) {
      return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else {
      markIfInferred("remote", "remoteEligible");
    }
  }

  if (filters.visaSponsorship !== undefined) {
    if (job.visaSponsorship === null) {
      if (!checkUnknown("visaSponsorship"))
        return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else if (filters.visaSponsorship !== job.visaSponsorship) {
      return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else {
      markIfInferred("visaSponsorship", "visaSponsorship");
    }
  }

  if (filters.locations) {
    if (!job.locations?.length) {
      if (!checkUnknown("locations"))
        return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else if (segmentOverlap(filters.locations, job.locations) === 0) {
      return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else {
      markIfInferred("locations", "locations");
    }
  }

  if (filters.geoRestrictions) {
    if (!job.geoRestrictions?.length) {
      if (!checkUnknown("geoRestrictions"))
        return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else if (!geoMatches(filters.geoRestrictions, job.geoRestrictions)) {
      return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else {
      markIfInferred("geoRestrictions", "geoRestrictions");
    }
  }

  if (filters.employmentTypes) {
    if (!job.employmentTypes?.length) {
      if (!checkUnknown("employmentTypes"))
        return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else if (overlap(filters.employmentTypes, job.employmentTypes) === 0) {
      return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else {
      markIfInferred("employmentTypes", "employmentTypes");
    }
  }

  if (filters.language) {
    if (!job.language) {
      if (!checkUnknown("language"))
        return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else if (!languageMatches(filters.language, job.language)) {
      return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else {
      markIfInferred("language", "language");
    }
  }

  if (filters.publishedFrom || filters.publishedUntil) {
    if (!job.publishedAt) {
      if (!checkUnknown("publishedAt"))
        return { pass: false, matchStatus: "confirmed", uncertainFields };
    } else {
      const published = Date.parse(job.publishedAt);
      if (
        (filters.publishedFrom &&
          published < Date.parse(filters.publishedFrom)) ||
        (filters.publishedUntil &&
          published > Date.parse(filters.publishedUntil))
      ) {
        return { pass: false, matchStatus: "confirmed", uncertainFields };
      }
      markIfInferred("publishedAt", "publishedAt");
    }
  }

  const content = normalize(
    [
      job.title,
      job.company,
      job.excerpt,
      ...(job.requiredSkills ?? []),
      ...(job.locations ?? []),
      ...(job.geoRestrictions ?? []),
    ].join(" "),
  );
  if (
    !(filters.includeKeywords ?? []).every((word) =>
      content.includes(normalize(word)),
    )
  )
    return { pass: false, matchStatus: "confirmed", uncertainFields };
  if (
    (filters.excludeKeywords ?? []).some((word) =>
      content.includes(normalize(word)),
    )
  )
    return { pass: false, matchStatus: "confirmed", uncertainFields };

  return {
    pass: true,
    matchStatus: uncertainFields.length > 0 ? "uncertain" : "confirmed",
    uncertainFields,
  };
}

function queryRelevanceScore(query: string, job: JobOpportunity): number {
  const terms = [...new Set(normalize(query).split(" ").filter(Boolean))];
  if (!terms.length) return 0;
  const title = normalize(job.title);
  const body = normalize(
    [job.company, job.excerpt, ...(job.requiredSkills ?? [])].join(" "),
  );
  const titleHits =
    terms.filter((t) => title.includes(t)).length / terms.length;
  const bodyHits = terms.filter((t) => body.includes(t)).length / terms.length;
  return Math.min(1, titleHits * 0.7 + bodyHits * 0.3);
}

function evidenceQualityScore(job: JobOpportunity): number {
  const fields: (keyof JobOpportunity)[] = [
    "company",
    "locations",
    "remoteEligible",
    "employmentTypes",
    "salary",
    "requiredSkills",
    "publishedAt",
    "applicationUrl",
    "seniority",
  ];
  let score = 0;
  for (const field of fields) {
    if (job[field] !== null) {
      score += fieldStateOf(job, field) === "confirmed" ? 1 : 0.6;
    }
  }
  const base = score / fields.length;
  const evidenceBonus = job.sources.some((s) => s.evidence.length > 0)
    ? 0.05
    : 0;
  const corroborationBonus = job.sources.length > 1 ? 0.1 : 0;
  return Math.min(1, base + evidenceBonus + corroborationBonus);
}

function sourceReliabilityScore(job: JobOpportunity): number {
  const hasPostingId = job.sources.some((s) => s.postingId !== null);
  const hasDirectApply = job.applicationUrl !== null;
  const multiSource = job.sources.length > 1;
  const hasConflict = Object.values(job.fieldStates ?? {}).some(
    (s) => s === "conflicting",
  );
  let score = 0.4;
  if (hasPostingId) score += 0.25;
  if (hasDirectApply) score += 0.2;
  if (multiSource) score += 0.15;
  if (hasConflict) score -= 0.15;
  return Math.max(0, Math.min(1, score));
}

// Score requested criteria using equal weights by default or caller-supplied weights.
function rank(
  job: JobOpportunity,
  request: SearchRequest,
  reference: number,
  matchStatus: "confirmed" | "uncertain",
  uncertainFields: string[],
): RankedOpportunity {
  const prefs = request.preferences ?? {};
  const weights = prefs.weights;
  const hasCustomWeights =
    weights !== undefined && Object.keys(weights).length > 0;
  const contributions: RankedOpportunity["contributions"] = [];
  const add = (criterion: RankingCriterion, score: number) => {
    if (hasCustomWeights) {
      contributions.push({
        criterion,
        score,
        weight: weights[criterion] ?? 1,
      });
    } else {
      contributions.push({ criterion, score });
    }
  };

  if (prefs.skills)
    add(
      "skills",
      overlap(prefs.skills, job.requiredSkills) /
        new Set(prefs.skills.map(normalize)).size,
    );
  if (prefs.locations)
    add(
      "locations",
      Number(segmentOverlap(prefs.locations, job.locations) > 0),
    );
  if (prefs.employmentTypes)
    add(
      "employmentTypes",
      Number(overlap(prefs.employmentTypes, job.employmentTypes) > 0),
    );
  if (prefs.timezones)
    add("timezones", Number(overlap(prefs.timezones, job.timezones) > 0));
  if (prefs.remote !== undefined)
    add("remote", Number(prefs.remote === job.remoteEligible));
  if (prefs.seniority)
    add(
      "seniority",
      Number(normalize(prefs.seniority) === normalize(job.seniority ?? "")),
    );
  if (prefs.preferRecent) {
    const age = job.publishedAt
      ? reference - Date.parse(job.publishedAt)
      : Infinity;
    add("recency", age < 0 ? 0 : Math.max(0, 1 - age / (30 * 86400000)));
  }
  if (prefs.geoRestrictions)
    add(
      "geoRestrictions",
      Number(geoMatches(prefs.geoRestrictions, job.geoRestrictions)),
    );
  if (prefs.workingHourOverlap)
    add(
      "workingHourOverlap",
      Number(
        segmentOverlap(prefs.workingHourOverlap, job.workingHourOverlap) > 0,
      ),
    );
  if (prefs.visaSponsorship !== undefined)
    add(
      "visaSponsorship",
      Number(prefs.visaSponsorship === job.visaSponsorship),
    );
  if (prefs.preferQueryRelevance || weights?.queryRelevance !== undefined)
    add("queryRelevance", queryRelevanceScore(request.query, job));
  if (prefs.preferEvidenceQuality || weights?.evidenceQuality !== undefined)
    add("evidenceQuality", evidenceQualityScore(job));
  if (prefs.preferSourceReliability || weights?.sourceReliability !== undefined)
    add("sourceReliability", sourceReliabilityScore(job));

  const totalWeight = contributions.reduce(
    (sum, item) => sum + (item.weight ?? 1),
    0,
  );
  const score =
    contributions.reduce(
      (sum, item) => sum + item.score * (item.weight ?? 1),
      0,
    ) / (totalWeight || 1);
  return {
    job,
    score,
    matchStatus,
    ...(uncertainFields.length > 0 ? { uncertainFields } : {}),
    contributions,
  };
}

export function processJobs(
  jobs: JobOpportunity[],
  request: SearchRequest,
  reference: number,
  limit: number,
) {
  const unique = deduplicate(jobs);
  const ranked: RankedOpportunity[] = [];
  for (const job of unique) {
    const evaluation = evaluateFilters(job, request.filters ?? {});
    if (!evaluation.pass) continue;
    ranked.push(
      rank(
        job,
        request,
        reference,
        evaluation.matchStatus,
        evaluation.uncertainFields,
      ),
    );
  }
  const key = (entry: RankedOpportunity) =>
    JSON.stringify([
      identities(entry.job),
      entry.job.sources[0]?.url,
      entry.job.title,
    ]);
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      (a.matchStatus === b.matchStatus
        ? 0
        : a.matchStatus === "confirmed"
          ? -1
          : 1) ||
      compare(key(a), key(b)),
  );
  return {
    opportunities: ranked.slice(0, limit),
    unique: unique.length,
    filteredOut: unique.length - ranked.length,
  };
}
