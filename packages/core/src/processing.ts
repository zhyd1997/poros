import type {
  FieldState,
  JobOpportunity,
  JobSource,
  RankedOpportunity,
} from "./result.js";
import type {
  RankingCriterion,
  RankingMode,
  SearchRequest,
  UnknownPolicy,
} from "./request.js";
import {
  canonicalGeoToken,
  effectiveGeoFieldState,
  evaluateGeoEligibilityField,
  evaluateGeoOutcome,
  reconcileGeoEligibility,
  splitGeoSegments,
} from "./geography.js";
import {
  attachSearchableContent,
  buildJobSearchableText,
  getSearchableContent,
  matchesKeyword,
  scoreTermMatches,
  tokenizeSearchQuery,
} from "./keywords.js";
import {
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  evaluatePublicationWindow,
  publicationRecencyScore,
  resolveJobPublicationWindow,
} from "./temporal.js";

const normalize = (text: string) =>
  text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Only strip known tracking/analytics parameters; preserve functional query parameters.
const TRACKING_PARAMS =
  /^(?:utm_[a-z0-9_]+|gclid|fbclid|msclkid|mc_cid|mc_eid|ref|ref_src|trk|trkinfo|lever-origin|lever-source|gh_src|iis|iisn|_ga|_gl)$/i;
const ID_PARAMS = [
  "gh_jid",
  "jobId",
  "job_id",
  "jk",
  "ashby_jid",
  "req",
  "requisitionId",
  "vacancyId",
  "postingId",
];
const GREENHOUSE_US_HOSTS = new Set([
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
]);
const GREENHOUSE_EU_HOSTS = new Set([
  "boards.eu.greenhouse.io",
  "job-boards.eu.greenhouse.io",
]);
const LEVER_HOSTS = new Set(["jobs.lever.co", "jobs.eu.lever.co"]);
const UUID_SEGMENT =
  "[a-f\\d]{8}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{12}";
const LEVER_PATH = new RegExp(`^/[\\w-]+/${UUID_SEGMENT}(?:/apply)?$`, "i");
const ASHBY_PATH = new RegExp(
  `^/[\\w-]+/${UUID_SEGMENT}(?:/application)?$`,
  "i",
);

/**
 * Compute a canonical deduplication URL identity without mutating stored
 * original application URLs or source URLs. Returns `null` for generic board,
 * search, or career landing pages that cannot uniquely identify a requisition.
 */
export function canonicalPostingUrl(raw: string): string | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  for (const key of new URLSearchParams(url.search).keys()) {
    if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";

  // Canonicalize equivalent Greenhouse board hostnames (preserving US vs EU regions).
  if (
    GREENHOUSE_US_HOSTS.has(url.hostname) &&
    /^\/[\w-]+\/jobs\/\d+$/i.test(url.pathname)
  ) {
    url.hostname = "boards.greenhouse.io";
    return url.href;
  }
  if (
    GREENHOUSE_EU_HOSTS.has(url.hostname) &&
    /^\/[\w-]+\/jobs\/\d+$/i.test(url.pathname)
  ) {
    url.hostname = "boards.eu.greenhouse.io";
    return url.href;
  }
  if (LEVER_HOSTS.has(url.hostname) && LEVER_PATH.test(url.pathname)) {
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
    url.pathname = url.pathname.replace(/\/apply$/i, "");
    return url.href;
  }
  if (
    url.hostname === "apply.workable.com" &&
    /^\/[\w-]+\/j\/[a-z0-9]+$/i.test(url.pathname)
  ) {
    return url.href;
  }
  if (
    url.hostname.endsWith(".recruitee.com") &&
    /^\/o\/[^/]+$/i.test(url.pathname)
  ) {
    return url.href;
  }
  if (
    url.hostname.endsWith(".teamtailor.com") &&
    /^\/jobs\/[^/]+$/i.test(url.pathname)
  ) {
    return url.href;
  }
  if (
    url.hostname === "github.com" &&
    /^\/[\w.-]+\/[\w.-]+\/(?:issues|discussions)\/\d+$/i.test(url.pathname)
  ) {
    return url.href;
  }
  if (
    url.hostname === "news.ycombinator.com" &&
    url.pathname === "/item" &&
    /^\d+$/.test(url.searchParams.get("id") ?? "")
  ) {
    return `https://news.ycombinator.com/item?id=${url.searchParams.get("id")}`;
  }
  if (
    (url.hostname === "v2ex.com" || url.hostname === "www.v2ex.com") &&
    /^\/t\/\d+$/i.test(url.pathname)
  ) {
    url.hostname = "v2ex.com";
    url.search = "";
    return url.href;
  }
  if (
    (url.hostname === "eleduck.com" || url.hostname === "www.eleduck.com") &&
    /^\/posts\/[^/]+$/i.test(url.pathname)
  ) {
    url.hostname = "eleduck.com";
    return url.href;
  }

  const hasIdParam = ID_PARAMS.some((key) => url.searchParams.get(key));
  if (
    /\/(?:apply|search|list|all|openings|jobs|careers|positions)$/i.test(
      url.pathname,
    ) &&
    !hasIdParam
  )
    return null;
  // Generic board and application landing pages cannot establish identity.
  if (
    !/\/(?:jobs?|positions?|postings?|openings?|careers|requisitions?|vacancies|listing)\/[^/]+$/i.test(
      url.pathname,
    ) &&
    !hasIdParam
  )
    return null;
  return url.href;
}

function identities(job: JobOpportunity): string[] {
  const ids = job.sources.flatMap((source) =>
    source.postingId === null
      ? []
      : [JSON.stringify([source.provider, source.postingId])],
  );
  const urls = [
    job.applicationUrl,
    ...job.sources.map((source) => source.url),
  ].flatMap((raw) => (raw ? (canonicalPostingUrl(raw) ?? []) : []));
  return [...new Set([...ids, ...urls])].sort();
}

const COMPANY_SUFFIX_PATTERN =
  /(?:,?\s+(?:inc\.?|incorporated|llc|l\.l\.c\.?|ltd\.?|limited|corp\.?|corporation|co\.?|company|gmbh|plc|sas|s\.a\.s\.?|b\.v\.?|bv|pty\.?\s+ltd\.?|ag|s\.r\.l\.?))+$/i;

function normalizeCompany(name: string): string {
  const base = normalize(name)
    .replace(COMPANY_SUFFIX_PATTERN, "")
    .replace(/[.,]+$/, "")
    .trim();
  return base || normalize(name);
}

function canonicalLocationToken(token: string): string {
  return canonicalGeoToken(token).toLowerCase();
}

function locationSegments(value: string): string[] {
  return splitGeoSegments(value);
}

function segmentOverlap(wanted: string[], actual: string[] | null): number {
  if (!actual?.length) return 0;
  const available = new Set(actual.flatMap(locationSegments));
  return [...new Set(wanted.map(normalize))].filter((value) => {
    if (available.has(value)) return true;
    const canon = canonicalGeoToken(value);
    return available.has(canon) || available.has(canon.toLowerCase());
  }).length;
}

function overlap(wanted: string[], actual: string[] | null): number {
  const available = new Set(actual?.map(normalize));
  return [...new Set(wanted.map(normalize))].filter((value) =>
    available.has(value),
  ).length;
}

function compatible(left: JobOpportunity, right: JobOpportunity): boolean {
  if (
    left.company &&
    right.company &&
    normalizeCompany(left.company) !== normalizeCompany(right.company)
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
        reconcileLocations([left.locations, right.locations]) === null))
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

function hasKnownValue(value: unknown): boolean {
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
function fieldStateOf(job: JobOpportunity, key: string): FieldState {
  const value = job[key as keyof JobOpportunity];
  const explicit = job.fieldStates?.[key];
  if (explicit === "unknown" || explicit === "conflicting") return explicit;
  if (!hasKnownValue(value)) return "unknown";
  return explicit ?? "confirmed";
}

interface Observation<T> {
  recordIndex: number;
  value: T;
  state: "confirmed" | "inferred";
  record: JobOpportunity;
}

function collectObservations<K extends keyof JobOpportunity>(
  records: JobOpportunity[],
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

function recordSortKey(record: JobOpportunity): string {
  const s = record.sources[0];
  return JSON.stringify([
    s?.provider ?? "",
    s?.postingId ?? "",
    s?.url ?? "",
    s?.retrievedAt ?? "",
    record.title,
  ]);
}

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

function reconcileLocations(sets: string[][]): string[] | null {
  // Check pairwise compatibility: every location in each set must be compatible with
  // at least one location in every other set (alias, hierarchical containment, or subset).
  const allEntries: string[] = [];
  for (let i = 0; i < sets.length; i++) {
    const left = sets[i]!;
    for (let j = i + 1; j < sets.length; j++) {
      const right = sets[j]!;
      const leftCompatible = left.some((a) =>
        right.some((b) => locationSubsumes(a, b) || locationSubsumes(b, a)),
      );
      if (!leftCompatible) return null;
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
    if (kept.some((existing) => locationSubsumes(existing, candidate)))
      continue;
    kept.push(candidate);
  }
  return kept.length ? kept : null;
}

type Salary = NonNullable<JobOpportunity["salary"]>;

function reconcileSalaries(salaries: Salary[]): Salary | null {
  let currency: string | null = null;
  let period: Salary["period"] = null;
  let min: number | null = null;
  let max: number | null = null;

  for (const sal of salaries) {
    if (sal.currency !== null) {
      if (currency !== null && currency !== sal.currency) return null;
      currency = sal.currency;
    }
    if (sal.period !== null) {
      if (period !== null && period !== sal.period) return null;
      period = sal.period;
    }
    if (sal.min !== null) {
      if (min !== null && min !== sal.min) return null;
      min = sal.min;
    }
    if (sal.max !== null) {
      if (max !== null && max !== sal.max) return null;
      max = sal.max;
    }
  }
  if (min !== null && max !== null && min > max) return null;
  if (min === null && max === null) return null;
  return { min, max, currency, period };
}

function isDateOnlyTimestamp(iso: string, record: JobOpportunity): boolean {
  if (!/T00:00:00(?:\.000)?Z$/.test(iso)) return false;
  const datePart = iso.slice(0, 10);
  return (
    record.sources.some((s) =>
      s.evidence.some(
        (e) => e.field === "publishedAt" && e.excerpt.trim() === datePart,
      ),
    ) || iso.endsWith("T00:00:00Z")
  );
}

function reconcilePublishedAt(
  observations: Observation<string>[],
): string | null {
  const uniqueInstants = new Set(observations.map((o) => Date.parse(o.value)));
  if (uniqueInstants.size === 1) {
    // Prefer confirmed, then lexicographically canonical ISO string.
    const sorted = [...observations].sort(
      (a, b) =>
        (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
        compare(a.value, b.value),
    );
    return sorted[0]!.value;
  }
  // Check if all timestamps refer to the same UTC calendar date and all differences
  // are between date-only (00:00:00Z) and a single full-precision timestamp on that date.
  const dates = new Set(
    observations.map((o) =>
      new Date(Date.parse(o.value)).toISOString().slice(0, 10),
    ),
  );
  if (dates.size !== 1) return null;
  const precise = observations.filter(
    (o) => !isDateOnlyTimestamp(o.value, o.record),
  );
  if (precise.length === 0) return observations[0]!.value;
  const preciseInstants = new Set(precise.map((o) => Date.parse(o.value)));
  if (preciseInstants.size === 1) return precise[0]!.value;
  return null;
}

function valueSignature(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify(
      [...new Set(value.map((v) => normalize(String(v))))].sort(),
    );
  }
  if (typeof value === "string") return JSON.stringify(normalize(value));
  return JSON.stringify(value);
}

function merge(rawRecords: JobOpportunity[]): JobOpportunity {
  const records = [...rawRecords].sort((a, b) =>
    compare(recordSortKey(a), recordSortKey(b)),
  );
  const first = records[0]!;
  const job: JobOpportunity = {
    ...first,
    fieldStates: undefined,
    sources: [],
  };
  const mergedStates: Record<string, FieldState> = {};
  const extraEvidenceByRecord = new Map<
    number,
    { field: string; excerpt: string; status: FieldState }[]
  >();
  const addRecordEvidence = (
    recordIndex: number,
    field: string,
    excerpt: string,
    status: FieldState,
  ) => {
    const list = extraEvidenceByRecord.get(recordIndex) ?? [];
    if (
      !list.some(
        (e) =>
          e.field === field && e.excerpt === excerpt && e.status === status,
      )
    ) {
      list.push({ field, excerpt, status });
      extraEvidenceByRecord.set(recordIndex, list);
    }
  };

  // Preserve any custom/extra fieldStates keys not handled explicitly below.
  for (const record of records) {
    if (!record.fieldStates) continue;
    for (const [field, state] of Object.entries(record.fieldStates)) {
      const current = mergedStates[field];
      if (!current || current === "unknown") mergedStates[field] = state;
      else if (current === "inferred" && state === "confirmed")
        mergedStates[field] = "confirmed";
    }
  }

  // 1. Skills: union compatible observations case-insensitively while preserving provenance.
  {
    const { observations } = collectObservations(records, "requiredSkills");
    if (observations.length > 0) {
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
        for (const skill of obs.value) {
          const key = normalize(skill);
          if (!key) continue;
          const existing = canonicalByLower.get(key);
          if (!existing) {
            canonicalByLower.set(key, {
              label: skill,
              confirmed: obs.state === "confirmed",
            });
          } else if (!existing.confirmed && obs.state === "confirmed") {
            canonicalByLower.set(key, { label: skill, confirmed: true });
          }
        }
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
    } else {
      job.requiredSkills = null;
    }
  }

  // 2. Excerpt: prefer the most informative non-null content deterministically.
  {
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
    if (excerpts.length > 0) {
      excerpts.sort(
        (a, b) =>
          b.text.trim().length - a.text.trim().length ||
          (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
          compare(a.text, b.text),
      );
      job.excerpt = excerpts[0]!.text;
    } else {
      job.excerpt = null;
    }
  }

  // 3. Application URL: preserve original functional application link; prefer specific posting URL.
  {
    const urls = records
      .map((r) => r.applicationUrl)
      .filter((u): u is string => u !== null);
    if (urls.length > 0) {
      urls.sort(
        (a, b) =>
          Number(canonicalPostingUrl(b) !== null) -
            Number(canonicalPostingUrl(a) !== null) || compare(a, b),
      );
      job.applicationUrl = urls[0]!;
    } else {
      job.applicationUrl = null;
    }
  }

  // 4. Updated timestamp: chronological latest rather than false conflict.
  {
    const { observations } = collectObservations(records, "updatedAt");
    if (observations.length > 0) {
      const confirmed = observations.filter((o) => o.state === "confirmed");
      const pool = confirmed.length ? confirmed : observations;
      const sorted = [...pool].sort(
        (a, b) =>
          Date.parse(b.value) - Date.parse(a.value) ||
          compare(a.value, b.value),
      );
      const latest = sorted[0]!;
      job.updatedAt = latest.value;
      mergedStates.updatedAt = latest.state;
      // Preserve distinct earlier timestamps in source evidence.
      const latestMs = Date.parse(latest.value);
      for (const obs of observations) {
        if (Date.parse(obs.value) !== latestMs) {
          addRecordEvidence(obs.recordIndex, "updatedAt", obs.value, obs.state);
        }
      }
    } else {
      job.updatedAt = null;
    }
  }

  // 5. Generic precedence-aware reconciler for factual/eligibility fields.
  const mergeWithPrecedence = <K extends keyof JobOpportunity>(
    key: K,
    reconcile: (
      obs: Observation<NonNullable<JobOpportunity[K]>>[],
    ) => NonNullable<JobOpportunity[K]> | null,
  ) => {
    const { observations, anyConflicting } = collectObservations(records, key);
    if (observations.length === 0) {
      job[key] = null as JobOpportunity[K];
      if (anyConflicting) mergedStates[key] = "conflicting";
      return;
    }

    const reconciledAll = reconcile(observations);
    if (reconciledAll !== null && !anyConflicting) {
      job[key] = reconciledAll;
      mergedStates[key] = observations.some((o) => o.state === "confirmed")
        ? "confirmed"
        : "inferred";
      return;
    }

    // Disagreement exists. Check confirmed vs inferred precedence without discarding contradiction.
    const confirmed = observations.filter((o) => o.state === "confirmed");
    const inferred = observations.filter((o) => o.state === "inferred");
    const reconciledConfirmed =
      confirmed.length > 0 ? reconcile(confirmed) : null;

    if (
      reconciledConfirmed !== null &&
      !anyConflicting &&
      inferred.length > 0
    ) {
      // Confirmed observations agree with each other, but an inferred observation disagrees.
      // Retain the confirmed value (higher authority), downgrade state to "inferred" to avoid
      // claiming uncontested certainty, and record contradictory observations in evidence.
      job[key] = reconciledConfirmed;
      mergedStates[key] = "inferred";
      for (const obs of inferred) {
        if (reconcile([...confirmed, obs]) === null) {
          addRecordEvidence(
            obs.recordIndex,
            key,
            JSON.stringify(obs.value),
            "conflicting",
          );
        }
      }
      for (const obs of confirmed) {
        addRecordEvidence(
          obs.recordIndex,
          key,
          JSON.stringify(obs.value),
          "confirmed",
        );
      }
      return;
    }

    // Confirmed vs confirmed (or inferred vs inferred) conflict: do not fabricate certainty.
    job[key] = null as JobOpportunity[K];
    mergedStates[key] = "conflicting";
    for (const obs of observations) {
      addRecordEvidence(
        obs.recordIndex,
        key,
        JSON.stringify(obs.value),
        "conflicting",
      );
    }
  };

  // Company: corporate-suffix-aware comparison while retaining cleanest confirmed name.
  mergeWithPrecedence("company", (obs) => {
    const norms = new Set(obs.map((o) => normalizeCompany(o.value)));
    if (norms.size > 1) return null;
    const sorted = [...obs].sort(
      (a, b) =>
        (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
        b.value.length - a.value.length ||
        compare(a.value, b.value),
    );
    return sorted[0]!.value;
  });

  // PublishedAt: preserve temporal precision across same-day date-only vs ISO timestamps.
  mergeWithPrecedence("publishedAt", reconcilePublishedAt);

  // Locations: distinguish aliases and hierarchical specificity from genuine conflicts.
  mergeWithPrecedence("locations", (obs) =>
    reconcileLocations(obs.map((o) => o.value)),
  );

  // Salary: preserve currency, period, ranges, and incompatible observations.
  mergeWithPrecedence("salary", (obs) =>
    reconcileSalaries(obs.map((o) => o.value)),
  );

  // Exact-equality fields (strict compatibility; never merge mutually exclusive values).
  const exactReconcile = <T>(obs: Observation<T>[]): T | null => {
    const sigs = new Set(obs.map((o) => valueSignature(o.value)));
    if (sigs.size > 1) return null;
    const sorted = [...obs].sort(
      (a, b) =>
        (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
        a.recordIndex - b.recordIndex,
    );
    return sorted[0]!.value;
  };

  for (const key of [
    "remoteEligible",
    "visaSponsorship",
    "timezones",
    "workingHourOverlap",
    "employmentTypes",
    "language",
    "seniority",
  ] as const) {
    mergeWithPrecedence(key, exactReconcile);
  }

  // Geographic eligibility: explicitly reconcile structured geoEligibility and legacy geoRestrictions.
  {
    const reconciledGeo = reconcileGeoEligibility(records);
    job.geoRestrictions = reconciledGeo.geoRestrictions;
    if (reconciledGeo.geoEligibility) {
      job.geoEligibility = reconciledGeo.geoEligibility;
    } else {
      delete job.geoEligibility;
    }
    delete mergedStates.geoEligibility;
    if (reconciledGeo.state !== null) {
      mergedStates.geoRestrictions = reconciledGeo.state;
      if (reconciledGeo.geoEligibility) {
        mergedStates.geoEligibility = reconciledGeo.state;
      }
    } else {
      delete mergedStates.geoRestrictions;
    }
    for (const ev of reconciledGeo.extraEvidence) {
      addRecordEvidence(ev.recordIndex, ev.field, ev.excerpt, ev.status);
    }
  }

  // Candidate classification confidence: preserve uncertainty unless corroborated by a confirmed job source.
  {
    const anyExplicitCls = records.some(
      (r) =>
        r.fieldStates?.candidateClassification !== undefined ||
        r.sources.some((s) =>
          s.evidence.some((e) => e.field === "candidate_kind"),
        ),
    );
    if (anyExplicitCls) {
      const states = records.map((r) => {
        const cls = effectiveCandidateClassificationState(r);
        // Structured job/ATS adapters without candidateClassification are confirmed job sources.
        return cls ?? "confirmed";
      });
      if (states.includes("confirmed")) {
        mergedStates.candidateClassification = "confirmed";
      } else if (states.includes("inferred")) {
        mergedStates.candidateClassification = "inferred";
      } else if (states.includes("conflicting")) {
        mergedStates.candidateClassification = "conflicting";
      } else {
        mergedStates.candidateClassification = "unknown";
      }
    }
  }

  // Ensure fieldStates never contradicts merged values (strip stale confirmed/inferred on null).
  for (const [field, state] of Object.entries(mergedStates)) {
    if (
      (state === "confirmed" || state === "inferred") &&
      field in job &&
      !hasKnownValue(job[field as keyof JobOpportunity])
    ) {
      delete mergedStates[field];
    }
  }
  if (Object.keys(mergedStates).length > 0) job.fieldStates = mergedStates;

  // Keep publishedWindow consistent with merged publishedAt and conflict status.
  if (mergedStates.publishedAt === "conflicting") {
    delete job.publishedWindow;
  } else if (job.publishedAt) {
    const exactMatch = records.find(
      (r) =>
        r.publishedAt !== null &&
        r.publishedAt === job.publishedAt &&
        (!r.publishedWindow || r.publishedWindow.precision === "exact") &&
        !isDateOnlyTimestamp(r.publishedAt, r),
    );
    if (exactMatch) {
      if (records.some((r) => r.publishedWindow !== undefined)) {
        job.publishedWindow = createExactPublicationWindow(job.publishedAt);
      }
    } else {
      const dateWin = records.find(
        (r) => r.publishedWindow?.precision === "date-only",
      )?.publishedWindow;
      if (dateWin) {
        job.publishedWindow = dateWin;
      } else if (records.some((r) => r.publishedWindow !== undefined)) {
        const created = createDateOnlyPublicationWindow(
          job.publishedAt.slice(0, 10),
        );
        if (created) job.publishedWindow = created;
      }
    }
  } else {
    const relativeWin = records.find(
      (r) => r.publishedWindow && r.publishedWindow.precision !== "unknown",
    )?.publishedWindow;
    if (relativeWin) job.publishedWindow = relativeWin;
    else delete job.publishedWindow;
  }

  // Assemble deduplicated source provenance preserving retrieval evidence and conflict observations.
  const sourceMap = new Map<string, JobSource>();
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    const extras = extraEvidenceByRecord.get(i) ?? [];
    for (const source of record.sources) {
      const mergedEvidence =
        record.sources.length === 1 && extras.length > 0
          ? [...source.evidence, ...extras]
          : [...source.evidence];
      const dedupedEvidence = [
        ...new Map(mergedEvidence.map((e) => [JSON.stringify(e), e])).values(),
      ];
      const enriched: JobSource = { ...source, evidence: dedupedEvidence };
      const key = JSON.stringify(enriched);
      if (!sourceMap.has(key)) sourceMap.set(key, enriched);
    }
  }
  job.sources = [...sourceMap.values()];

  // Preserve the richest bounded internal searchable content across merged records.
  const searchableTexts = records
    .map((r) => getSearchableContent(r))
    .filter((t): t is string => t !== null)
    .sort((a, b) => b.length - a.length || compare(a, b));
  if (searchableTexts.length > 0) {
    attachSearchableContent(job, searchableTexts[0]!);
  }
  return job;
}

function deduplicate(jobs: JobOpportunity[]): JobOpportunity[] {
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

function languageMatches(wanted: string, actual: string): boolean {
  const target = normalize(wanted);
  const candidate = normalize(actual);
  return candidate === target || candidate.startsWith(target + "-");
}

type FieldEvaluation =
  | "confirmed-match"
  | "confirmed-mismatch"
  | "inferred-match"
  | "inferred-mismatch"
  | "unknown"
  | "conflicting";

function evaluateField(
  job: JobOpportunity,
  jobField: keyof JobOpportunity,
  matches: () => boolean,
): FieldEvaluation {
  const state = fieldStateOf(job, jobField);
  if (state === "conflicting") return "conflicting";
  if (state === "unknown" || !hasKnownValue(job[jobField])) return "unknown";
  const matched = matches();
  if (state === "confirmed")
    return matched ? "confirmed-match" : "confirmed-mismatch";
  return matched ? "inferred-match" : "inferred-mismatch";
}

function applyPolicy(
  evaluation: FieldEvaluation,
  policy: UnknownPolicy,
  filterField: string,
  uncertainFields: string[],
): boolean {
  switch (evaluation) {
    case "confirmed-match":
      return true;
    case "confirmed-mismatch":
      return false;
    case "inferred-match":
      if (policy === "confirmed-only") return false;
      // Both "strict" (backward-compatible) and "include" accept inferred matches as uncertain.
      uncertainFields.push(filterField);
      return true;
    case "inferred-mismatch":
    case "unknown":
    case "conflicting":
      if (policy === "include") {
        uncertainFields.push(filterField);
        return true;
      }
      return false;
  }
}

function effectiveCandidateClassificationState(
  job: JobOpportunity,
): FieldState | null {
  const explicit = job.fieldStates?.candidateClassification;
  if (explicit) return explicit;
  let sawInferred = false;
  let sawUnknown = false;
  let sawConflicting = false;
  let sawConfirmed = false;
  for (const source of job.sources) {
    for (const ev of source.evidence) {
      if (ev.field !== "candidate_kind") continue;
      if (ev.excerpt === "uncertain" || ev.status === "unknown") {
        sawUnknown = true;
      } else if (ev.status === "conflicting") {
        sawConflicting = true;
      } else if (ev.status === "inferred") {
        sawInferred = true;
      } else if (ev.status === "confirmed") {
        sawConfirmed = true;
      }
    }
  }
  if (sawConfirmed) return "confirmed";
  if (sawInferred) return "inferred";
  if (sawConflicting) return "conflicting";
  if (sawUnknown) return "unknown";
  return null;
}

function evaluateFilters(
  job: JobOpportunity,
  filters: NonNullable<SearchRequest["filters"]>,
  reference: number,
): {
  pass: boolean;
  matchStatus: "confirmed" | "uncertain";
  uncertainFields: string[];
} {
  const policy: UnknownPolicy = filters.unknownPolicy ?? "strict";
  const uncertainFields: string[] = [];
  const reject = () => ({
    pass: false as const,
    matchStatus: "confirmed" as const,
    uncertainFields,
  });

  // Preserve candidate classification uncertainty even when no eligibility filters are requested.
  const clsState = effectiveCandidateClassificationState(job);
  if (
    clsState === "inferred" ||
    clsState === "unknown" ||
    clsState === "conflicting"
  ) {
    if (policy === "confirmed-only") return reject();
    uncertainFields.push("candidateClassification");
  }

  if (filters.remote !== undefined) {
    const evalResult = evaluateField(
      job,
      "remoteEligible",
      () => filters.remote === job.remoteEligible,
    );
    if (!applyPolicy(evalResult, policy, "remote", uncertainFields))
      return reject();
  }

  if (filters.visaSponsorship !== undefined) {
    const evalResult = evaluateField(
      job,
      "visaSponsorship",
      () => filters.visaSponsorship === job.visaSponsorship,
    );
    if (!applyPolicy(evalResult, policy, "visaSponsorship", uncertainFields))
      return reject();
  }

  if (filters.locations) {
    const wanted = filters.locations;
    const evalResult = evaluateField(
      job,
      "locations",
      () => segmentOverlap(wanted, job.locations) > 0,
    );
    if (!applyPolicy(evalResult, policy, "locations", uncertainFields))
      return reject();
  }

  if (filters.geoRestrictions) {
    const evalResult = evaluateGeoEligibilityField(
      filters.geoRestrictions,
      job,
      effectiveGeoFieldState(job),
    );
    if (!applyPolicy(evalResult, policy, "geoRestrictions", uncertainFields))
      return reject();
  }

  if (filters.employmentTypes) {
    const wanted = filters.employmentTypes;
    const evalResult = evaluateField(
      job,
      "employmentTypes",
      () => overlap(wanted, job.employmentTypes) > 0,
    );
    if (!applyPolicy(evalResult, policy, "employmentTypes", uncertainFields))
      return reject();
  }

  if (filters.language) {
    const wanted = filters.language;
    const evalResult = evaluateField(
      job,
      "language",
      () => job.language !== null && languageMatches(wanted, job.language),
    );
    if (!applyPolicy(evalResult, policy, "language", uncertainFields))
      return reject();
  }

  if (filters.publishedFrom || filters.publishedUntil) {
    const fromMs = filters.publishedFrom
      ? Date.parse(filters.publishedFrom)
      : null;
    const untilMs = filters.publishedUntil
      ? Date.parse(filters.publishedUntil)
      : null;
    const resolved = resolveJobPublicationWindow(
      job,
      reference,
      fieldStateOf(job, "publishedAt"),
    );
    const evalResult = evaluatePublicationWindow(
      resolved.window,
      resolved.state,
      fromMs,
      untilMs,
    );
    if (!applyPolicy(evalResult, policy, "publishedAt", uncertainFields))
      return reject();
  }

  if (filters.includeKeywords?.length || filters.excludeKeywords?.length) {
    const content = buildJobSearchableText(job);
    if (
      !(filters.includeKeywords ?? []).every((word) =>
        matchesKeyword(content, word),
      )
    )
      return reject();
    if (
      (filters.excludeKeywords ?? []).some((word) =>
        matchesKeyword(content, word),
      )
    )
      return reject();
  }

  return {
    pass: true,
    matchStatus: uncertainFields.length > 0 ? "uncertain" : "confirmed",
    uncertainFields,
  };
}

export interface SourceCorroboration {
  uniqueProviders: number;
  uniqueOriginIdentities: number;
  repeatedObservations: number;
  hasIndependentCorroboration: boolean;
}

/**
 * Analyze source provenance to distinguish repeated query observations and
 * same-ATS-URL multi-provider retrieval from independent source corroboration.
 */
export function analyzeSourceCorroboration(
  job: JobOpportunity,
): SourceCorroboration {
  const providers = new Set<string>();
  const originIdentities = new Set<string>();
  const uniqueProviderObservations = new Set<string>();

  for (const source of job.sources) {
    providers.add(source.provider);
    const canonical = canonicalPostingUrl(source.url);
    const origin =
      canonical ??
      (source.postingId
        ? `${source.provider}:${source.postingId}`
        : source.url);
    originIdentities.add(origin);
    uniqueProviderObservations.add(
      JSON.stringify([
        source.provider,
        source.postingId ?? canonical ?? source.url,
      ]),
    );
  }

  const uniqueProviders = providers.size;
  const uniqueOriginIdentities = originIdentities.size;
  const repeatedObservations = Math.max(
    0,
    job.sources.length - uniqueProviderObservations.size,
  );
  const hasIndependentCorroboration =
    uniqueProviders > 1 && uniqueOriginIdentities > 1;

  return {
    uniqueProviders,
    uniqueOriginIdentities,
    repeatedObservations,
    hasIndependentCorroboration,
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function titleRelevanceScore(query: string, job: JobOpportunity): number {
  const normQuery = normalize(query);
  const terms = tokenizeSearchQuery(query);
  if (!terms.length) return 0;
  const title = normalize(job.title);
  if (title === normQuery) return 1;
  const tokenRatio = scoreTermMatches(terms, title);
  const phraseBonus =
    normQuery.length > 1 && matchesKeyword(title, normQuery) ? 0.15 : 0;
  return clamp01(tokenRatio * 0.85 + phraseBonus);
}

function queryRelevanceScore(query: string, job: JobOpportunity): number {
  const terms = tokenizeSearchQuery(query);
  if (!terms.length) return 0;
  const titleScore = titleRelevanceScore(query, job);
  const body = buildJobSearchableText(job);
  const bodyScore = scoreTermMatches(terms, body);
  return clamp01(titleScore * 0.7 + bodyScore * 0.3);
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
  let filled = 0;
  for (const field of fields) {
    const state = fieldStateOf(job, field);
    if (state === "confirmed") filled += 1;
    else if (state === "inferred") filled += 0.6;
  }
  const base = 0.25 + 0.6 * (filled / fields.length);
  const evidenceBonus = job.sources.some((s) => s.evidence.length > 0)
    ? 0.05
    : 0;
  const corr = analyzeSourceCorroboration(job);
  const corroborationBonus = corr.hasIndependentCorroboration
    ? 0.1
    : corr.uniqueProviders > 1
      ? 0.04
      : 0;
  return clamp01(base + evidenceBonus + corroborationBonus);
}

function sourceReliabilityScore(job: JobOpportunity): number {
  const hasPostingId = job.sources.some((s) => s.postingId !== null);
  const hasDirectApply = job.applicationUrl !== null;
  const corr = analyzeSourceCorroboration(job);
  const hasConflict = Object.values(job.fieldStates ?? {}).some(
    (s) => s === "conflicting",
  );
  let score = 0.45;
  if (hasPostingId) score += 0.2;
  if (hasDirectApply) score += 0.15;
  if (corr.hasIndependentCorroboration) score += 0.15;
  else if (corr.uniqueProviders > 1) score += 0.05;
  if (hasConflict) score -= 0.15;
  return clamp01(score);
}

function recencyScore(
  job: JobOpportunity,
  reference: number,
  neutralWhenUnknown: boolean,
): number {
  const resolved = resolveJobPublicationWindow(
    job,
    reference,
    fieldStateOf(job, "publishedAt"),
  );
  return publicationRecencyScore(
    resolved.window,
    resolved.state,
    reference,
    neutralWhenUnknown,
  );
}

function eligibilityCertaintyScore(
  job: JobOpportunity,
  matchStatus: "confirmed" | "uncertain",
  uncertainFields: string[],
): number {
  if (matchStatus === "confirmed") return 1;
  const clsState = effectiveCandidateClassificationState(job);
  const clsPenalty =
    clsState === "unknown" || clsState === "conflicting" ? 0.25 : 0;
  return clamp01(
    0.7 - clsPenalty - 0.1 * Math.max(0, uncertainFields.length - 1),
  );
}

function weightedAverage(
  contributions: { score: number; weight?: number }[],
): number {
  if (!contributions.length) return 0;
  let maxWeight = 0;
  for (const item of contributions) {
    const w = item.weight ?? 1;
    if (w > maxWeight) maxWeight = w;
  }
  if (!(maxWeight > 0) || !Number.isFinite(maxWeight)) return 0;
  let weightedSum = 0;
  let totalScaledWeight = 0;
  for (const item of contributions) {
    const scaled = (item.weight ?? 1) / maxWeight;
    weightedSum += clamp01(item.score) * scaled;
    totalScaledWeight += scaled;
  }
  return totalScaledWeight > 0 ? clamp01(weightedSum / totalScaledWeight) : 0;
}

const DEFAULT_RANKING_WEIGHTS: Record<
  | "queryRelevance"
  | "titleRelevance"
  | "evidenceQuality"
  | "sourceReliability"
  | "recency"
  | "eligibilityCertainty",
  number
> = {
  queryRelevance: 0.35,
  titleRelevance: 0.2,
  evidenceQuality: 0.15,
  sourceReliability: 0.1,
  recency: 0.1,
  eligibilityCertainty: 0.1,
};

const DEFAULT_PREFERENCE_WEIGHT = 0.25;

function isFieldKnownForPreference(
  job: JobOpportunity,
  field: keyof JobOpportunity,
): boolean {
  const state =
    field === "geoRestrictions"
      ? effectiveGeoFieldState(job)
      : fieldStateOf(job, field);
  return state === "confirmed" || state === "inferred";
}

function rank(
  job: JobOpportunity,
  request: SearchRequest,
  reference: number,
  matchStatus: "confirmed" | "uncertain",
  uncertainFields: string[],
): RankedOpportunity {
  const prefs = request.preferences ?? {};
  const mode: RankingMode = prefs.mode ?? "augment";
  const weights = prefs.weights;
  const hasCustomWeights =
    weights !== undefined && Object.keys(weights).length > 0;
  const contributions: RankedOpportunity["contributions"] = [];
  const seen = new Set<RankingCriterion>();

  const add = (
    criterion: RankingCriterion,
    score: number,
    defaultWeight?: number,
  ) => {
    if (seen.has(criterion)) return;
    seen.add(criterion);
    const bounded = clamp01(score);
    if (mode === "augment") {
      contributions.push({
        criterion,
        score: bounded,
        weight:
          weights?.[criterion] ?? defaultWeight ?? DEFAULT_PREFERENCE_WEIGHT,
      });
    } else if (hasCustomWeights) {
      contributions.push({
        criterion,
        score: bounded,
        weight: weights[criterion] ?? defaultWeight ?? 1,
      });
    } else {
      contributions.push({ criterion, score: bounded });
    }
  };

  const queryRelevanceDisabled = prefs.preferQueryRelevance === false;
  const titleRelevanceDisabled =
    prefs.preferTitleRelevance === false ||
    (queryRelevanceDisabled && prefs.preferTitleRelevance !== true);
  const evidenceQualityDisabled = prefs.preferEvidenceQuality === false;
  const sourceReliabilityDisabled = prefs.preferSourceReliability === false;
  const recencyDisabled = prefs.preferRecent === false;
  const eligibilityCertaintyDisabled =
    prefs.preferEligibilityCertainty === false;

  // 1. Caller-supplied preference criteria (preserving deterministic order).
  if (prefs.skills) {
    const score = isFieldKnownForPreference(job, "requiredSkills")
      ? overlap(prefs.skills, job.requiredSkills) /
        new Set(prefs.skills.map(normalize)).size
      : 0;
    add("skills", score, DEFAULT_PREFERENCE_WEIGHT);
  }
  if (prefs.locations) {
    const score = isFieldKnownForPreference(job, "locations")
      ? Number(segmentOverlap(prefs.locations, job.locations) > 0)
      : 0;
    add("locations", score, DEFAULT_PREFERENCE_WEIGHT);
  }
  if (prefs.employmentTypes) {
    const score = isFieldKnownForPreference(job, "employmentTypes")
      ? Number(overlap(prefs.employmentTypes, job.employmentTypes) > 0)
      : 0;
    add("employmentTypes", score, DEFAULT_PREFERENCE_WEIGHT);
  }
  if (prefs.timezones) {
    const score = isFieldKnownForPreference(job, "timezones")
      ? Number(overlap(prefs.timezones, job.timezones) > 0)
      : 0;
    add("timezones", score, DEFAULT_PREFERENCE_WEIGHT);
  }
  if (prefs.remote !== undefined) {
    const score = isFieldKnownForPreference(job, "remoteEligible")
      ? Number(prefs.remote === job.remoteEligible)
      : 0;
    add("remote", score, DEFAULT_PREFERENCE_WEIGHT);
  }
  if (prefs.seniority) {
    const score = isFieldKnownForPreference(job, "seniority")
      ? Number(normalize(prefs.seniority) === normalize(job.seniority ?? ""))
      : 0;
    add("seniority", score, DEFAULT_PREFERENCE_WEIGHT);
  }
  if (
    !recencyDisabled &&
    (prefs.preferRecent === true || weights?.recency !== undefined)
  ) {
    add(
      "recency",
      recencyScore(job, reference, false),
      Math.max(DEFAULT_RANKING_WEIGHTS.recency, DEFAULT_PREFERENCE_WEIGHT),
    );
  }
  if (prefs.geoRestrictions) {
    const score = isFieldKnownForPreference(job, "geoRestrictions")
      ? Number(evaluateGeoOutcome(prefs.geoRestrictions, job) === "match")
      : 0;
    add("geoRestrictions", score, DEFAULT_PREFERENCE_WEIGHT);
  }
  if (prefs.workingHourOverlap) {
    const score = isFieldKnownForPreference(job, "workingHourOverlap")
      ? Number(
          segmentOverlap(prefs.workingHourOverlap, job.workingHourOverlap) > 0,
        )
      : 0;
    add("workingHourOverlap", score, DEFAULT_PREFERENCE_WEIGHT);
  }
  if (prefs.visaSponsorship !== undefined) {
    const score = isFieldKnownForPreference(job, "visaSponsorship")
      ? Number(prefs.visaSponsorship === job.visaSponsorship)
      : 0;
    add("visaSponsorship", score, DEFAULT_PREFERENCE_WEIGHT);
  }
  if (
    !queryRelevanceDisabled &&
    (prefs.preferQueryRelevance === true ||
      weights?.queryRelevance !== undefined)
  ) {
    add(
      "queryRelevance",
      queryRelevanceScore(request.query, job),
      DEFAULT_RANKING_WEIGHTS.queryRelevance,
    );
  }
  if (
    !titleRelevanceDisabled &&
    (prefs.preferTitleRelevance === true ||
      weights?.titleRelevance !== undefined)
  ) {
    add(
      "titleRelevance",
      titleRelevanceScore(request.query, job),
      DEFAULT_RANKING_WEIGHTS.titleRelevance,
    );
  }
  if (
    !evidenceQualityDisabled &&
    (prefs.preferEvidenceQuality === true ||
      weights?.evidenceQuality !== undefined)
  ) {
    add(
      "evidenceQuality",
      evidenceQualityScore(job),
      Math.max(
        DEFAULT_RANKING_WEIGHTS.evidenceQuality,
        DEFAULT_PREFERENCE_WEIGHT,
      ),
    );
  }
  if (
    !sourceReliabilityDisabled &&
    (prefs.preferSourceReliability === true ||
      weights?.sourceReliability !== undefined)
  ) {
    add(
      "sourceReliability",
      sourceReliabilityScore(job),
      Math.max(
        DEFAULT_RANKING_WEIGHTS.sourceReliability,
        DEFAULT_PREFERENCE_WEIGHT,
      ),
    );
  }
  if (
    !eligibilityCertaintyDisabled &&
    (prefs.preferEligibilityCertainty === true ||
      weights?.eligibilityCertainty !== undefined)
  ) {
    add(
      "eligibilityCertainty",
      eligibilityCertaintyScore(job, matchStatus, uncertainFields),
      DEFAULT_RANKING_WEIGHTS.eligibilityCertainty,
    );
  }

  // 2. Default ranking profile (active in augment mode unless explicitly disabled).
  if (mode === "augment") {
    if (!queryRelevanceDisabled) {
      add(
        "queryRelevance",
        queryRelevanceScore(request.query, job),
        DEFAULT_RANKING_WEIGHTS.queryRelevance,
      );
    }
    if (!titleRelevanceDisabled) {
      add(
        "titleRelevance",
        titleRelevanceScore(request.query, job),
        DEFAULT_RANKING_WEIGHTS.titleRelevance,
      );
    }
    if (!evidenceQualityDisabled) {
      add(
        "evidenceQuality",
        evidenceQualityScore(job),
        DEFAULT_RANKING_WEIGHTS.evidenceQuality,
      );
    }
    if (!sourceReliabilityDisabled) {
      add(
        "sourceReliability",
        sourceReliabilityScore(job),
        DEFAULT_RANKING_WEIGHTS.sourceReliability,
      );
    }
    if (!recencyDisabled) {
      add(
        "recency",
        recencyScore(job, reference, true),
        DEFAULT_RANKING_WEIGHTS.recency,
      );
    }
    if (!eligibilityCertaintyDisabled) {
      add(
        "eligibilityCertainty",
        eligibilityCertaintyScore(job, matchStatus, uncertainFields),
        DEFAULT_RANKING_WEIGHTS.eligibilityCertainty,
      );
    }
  }

  const score = weightedAverage(contributions);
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
    const evaluation = evaluateFilters(job, request.filters ?? {}, reference);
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
