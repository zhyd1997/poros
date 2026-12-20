import { cleanText } from "../http.js";
import type { CandidateClassification } from "./classify.js";
import {
  DEFAULT_WEB_SEARCH_SCOPES,
  OPEN_WEB_SCOPES,
  SCOPE_DOMAINS,
  domainPatternMatchesEntry,
  isDomainBackedScope,
  isLookalikeAtsHost,
  urlMatchesDomainRule,
  type WebSearchScope,
  type WebSearchScopeStrategy,
} from "./domains.js";
import {
  CAREER_SITE_QUERY_HINT,
  COMMUNITY_QUERY_HINT,
  PAID_OSS_QUERY_HINT,
} from "./signals.js";

export interface DiscoveryPlan {
  scopes: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains: string[];
  explicitIncludeDomains: boolean;
  includeUncertainCandidates: boolean;
  scopeStrategy?: WebSearchScopeStrategy;
  requestedScope?: WebSearchScope;
}

function isExcludedDomain(domain: string, excludeDomains: string[]): boolean {
  return excludeDomains.some((ex) => domainPatternMatchesEntry(domain, ex));
}

function collectScopeDomains(
  scopes: readonly WebSearchScope[],
  excludeDomains: string[],
): string[] | undefined {
  if (scopes.some((s) => OPEN_WEB_SCOPES.has(s))) return undefined;
  const union: string[] = [];
  for (const scope of scopes) {
    if (!isDomainBackedScope(scope)) continue;
    for (const domain of SCOPE_DOMAINS[scope]) {
      if (
        !union.includes(domain) &&
        !isExcludedDomain(domain, excludeDomains)
      ) {
        union.push(domain);
      }
    }
  }
  return union.length > 0 ? union : undefined;
}

function resolveScopesFromInput(
  scopes?: WebSearchScope[],
  includeDomains?: string[],
): WebSearchScope[] {
  if (scopes && scopes.length > 0) return [...new Set(scopes)];
  if (includeDomains && includeDomains.length > 0) return ["custom"];
  return [...DEFAULT_WEB_SEARCH_SCOPES];
}

function resolveEffectiveInclude(
  scopes: readonly WebSearchScope[],
  explicitInclude: string[] | undefined,
  excludeDomains: string[],
): string[] | undefined {
  if (!explicitInclude || explicitInclude.length === 0) {
    return collectScopeDomains(scopes, excludeDomains);
  }
  const filtered = explicitInclude.filter(
    (entry) => !isExcludedDomain(entry, excludeDomains),
  );
  if (filtered.length === 0) {
    throw new TypeError(
      "All includeDomains entries were excluded by excludeDomains",
    );
  }
  return filtered;
}

/**
 * Resolve search scopes and domain allowlist/blocklist with deterministic precedence.
 */
export function resolveDiscoveryPlan(input: {
  scopes?: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains?: string[];
  includeUncertainCandidates?: boolean;
}): DiscoveryPlan {
  const scopes = resolveScopesFromInput(input.scopes, input.includeDomains);
  const excludeDomains = [
    ...new Set((input.excludeDomains ?? []).map((d) => d.toLowerCase())),
  ];
  const explicitInclude = input.includeDomains
    ? [...new Set(input.includeDomains.map((d) => d.toLowerCase()))]
    : undefined;

  if (
    scopes.includes("custom") &&
    (!explicitInclude || explicitInclude.length === 0)
  ) {
    throw new TypeError("Scope 'custom' requires non-empty includeDomains");
  }

  const effectiveInclude = resolveEffectiveInclude(
    scopes,
    explicitInclude,
    excludeDomains,
  );
  return {
    scopes,
    ...(effectiveInclude ? { includeDomains: effectiveInclude } : {}),
    excludeDomains,
    explicitIncludeDomains: Boolean(
      explicitInclude && explicitInclude.length > 0,
    ),
    includeUncertainCandidates: input.includeUncertainCandidates ?? false,
    scopeStrategy: "combined",
  };
}

function resolvePerScopeInclude(
  scope: WebSearchScope,
  explicitInclude: string[] | undefined,
  excludeDomains: string[],
): string[] | undefined | null {
  if (explicitInclude && explicitInclude.length > 0) {
    return [...explicitInclude];
  }
  if (!isDomainBackedScope(scope)) return undefined;
  const filtered = SCOPE_DOMAINS[scope].filter(
    (domain) => !isExcludedDomain(domain, excludeDomains),
  );
  return filtered.length === 0 ? null : filtered;
}

/**
 * Resolve independent discovery plans for `scopeStrategy: "per-scope"`.
 */
export function resolvePerScopeDiscoveryPlans(input: {
  scopes?: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains?: string[];
  includeUncertainCandidates?: boolean;
}): {
  configuredScopes: WebSearchScope[];
  scopePlans: Map<WebSearchScope, DiscoveryPlan>;
} {
  const combined = resolveDiscoveryPlan(input);
  const explicitInclude = combined.explicitIncludeDomains
    ? combined.includeDomains
    : undefined;
  const scopePlans = new Map<WebSearchScope, DiscoveryPlan>();

  for (const scope of combined.scopes) {
    const effectiveInclude = resolvePerScopeInclude(
      scope,
      explicitInclude,
      combined.excludeDomains,
    );
    if (effectiveInclude === null) continue;
    scopePlans.set(scope, {
      scopes: [scope],
      ...(effectiveInclude ? { includeDomains: effectiveInclude } : {}),
      excludeDomains: [...combined.excludeDomains],
      explicitIncludeDomains: combined.explicitIncludeDomains,
      includeUncertainCandidates: combined.includeUncertainCandidates,
      scopeStrategy: "per-scope",
      requestedScope: scope,
    });
  }

  if (scopePlans.size === 0) {
    throw new TypeError(
      "All domains for selected scopes were excluded by excludeDomains",
    );
  }
  return { configuredScopes: combined.scopes, scopePlans };
}

export function initScopePlans(input: {
  scopeStrategy: WebSearchScopeStrategy;
  scopes?: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains?: string[];
  includeUncertainCandidates: boolean;
}): {
  combinedPlan: DiscoveryPlan;
  perScopePlans: Map<WebSearchScope, DiscoveryPlan>;
} {
  const planInput = {
    scopes: input.scopes,
    includeDomains: input.includeDomains,
    excludeDomains: input.excludeDomains,
    includeUncertainCandidates: input.includeUncertainCandidates,
  };
  const combinedPlan = resolveDiscoveryPlan(planInput);
  const perScopePlans =
    input.scopeStrategy === "per-scope"
      ? resolvePerScopeDiscoveryPlans(planInput).scopePlans
      : new Map<WebSearchScope, DiscoveryPlan>();
  return { combinedPlan, perScopePlans };
}

export function resolveActiveDiscoveryPlan(
  strategy: WebSearchScopeStrategy,
  group: string | undefined,
  combinedPlan: DiscoveryPlan,
  perScopePlans: ReadonlyMap<WebSearchScope, DiscoveryPlan>,
): { requestedScope?: WebSearchScope; activePlan: DiscoveryPlan } {
  const requestedScope =
    strategy === "per-scope" &&
    group &&
    perScopePlans.has(group as WebSearchScope)
      ? (group as WebSearchScope)
      : undefined;
  return {
    requestedScope,
    activePlan: requestedScope
      ? perScopePlans.get(requestedScope)!
      : combinedPlan,
  };
}

export function isUrlAllowedByPlan(url: URL, plan: DiscoveryPlan): boolean {
  if (isLookalikeAtsHost(url.hostname)) return false;
  if (plan.excludeDomains.some((rule) => urlMatchesDomainRule(url, rule))) {
    return false;
  }
  if (plan.includeDomains && plan.includeDomains.length > 0) {
    return plan.includeDomains.some((rule) => urlMatchesDomainRule(url, rule));
  }
  return true;
}

const SCOPE_MATCHERS: Readonly<
  Record<WebSearchScope, (c: CandidateClassification) => boolean>
> = {
  web: () => true,
  custom: () => true,
  ats: (c) => c.isAtsPosting,
  "career-sites": (c) =>
    c.originType === "career-site" ||
    c.kind === "job-posting" ||
    c.kind === "recruitment-post",
  "job-boards": (c) => c.originType === "job-board" || c.kind === "job-posting",
  community: (c) =>
    c.originType === "community" ||
    c.kind === "recruitment-post" ||
    c.kind === "freelance-opportunity",
  "open-source": (c) => c.kind === "bounty" || c.kind === "paid-open-source",
};

export function candidateMatchesPlan(
  classification: CandidateClassification,
  plan: DiscoveryPlan,
): boolean {
  if (!classification.accepted) {
    return (
      classification.kind === "uncertain" && plan.includeUncertainCandidates
    );
  }
  if (plan.explicitIncludeDomains) return true;
  return plan.scopes.some((scope) => SCOPE_MATCHERS[scope](classification));
}

function shapeSingleScopeQuery(trimmed: string, scope: WebSearchScope): string {
  if (scope === "career-sites") {
    return CAREER_SITE_QUERY_HINT.test(trimmed)
      ? trimmed
      : `${trimmed} job opening careers`;
  }
  if (scope === "community") {
    return COMMUNITY_QUERY_HINT.test(trimmed) ? trimmed : `${trimmed} hiring`;
  }
  if (scope === "open-source") {
    return PAID_OSS_QUERY_HINT.test(trimmed)
      ? trimmed
      : `${trimmed} paid open source bounty grant`;
  }
  return trimmed;
}

/**
 * Shape query phrasing lightly and deterministically while preserving search intent.
 */
export function shapeScopedQuery(
  baseQuery: string,
  plan: DiscoveryPlan,
): string {
  const trimmed = cleanText(baseQuery);
  if (plan.scopeStrategy === "per-scope" && plan.requestedScope) {
    return shapeSingleScopeQuery(trimmed, plan.requestedScope);
  }
  if (plan.includeDomains?.length || plan.scopes.includes("web")) {
    return trimmed;
  }
  if (plan.scopes.length === 1 && plan.scopes[0] === "career-sites") {
    return `${trimmed} job opening careers`;
  }
  if (plan.scopes.includes("open-source") && !plan.scopes.includes("ats")) {
    return `${trimmed} paid open source bounty grant`;
  }
  return trimmed;
}

function selectFittingClauses(
  clauses: readonly string[],
  baseLength: number,
  maxLength: number,
): string[] {
  const fitting: string[] = [];
  let reserve = 0;
  for (const clause of clauses) {
    if (baseLength + reserve + 1 + clause.length <= maxLength) {
      fitting.push(clause);
      reserve += 1 + clause.length;
    }
  }
  return fitting;
}

function appendIncludeSites(
  shaped: string,
  domains: readonly string[] | undefined,
  maxBeforeExclusions: number,
): string {
  if (!domains || domains.length === 0) return shaped;
  const clauses: string[] = [];
  for (const domain of domains) {
    const clause = `site:${domain.replace(/^\*\./, "")}`;
    const candidate =
      clauses.length === 0
        ? `${shaped} ${clause}`
        : `${shaped} (${[...clauses, clause].join(" OR ")})`;
    if (candidate.length > maxBeforeExclusions) break;
    clauses.push(clause);
  }
  if (clauses.length === 0) return shaped;
  const suffix =
    clauses.length === 1 ? clauses[0]! : `(${clauses.join(" OR ")})`;
  const candidate = `${shaped} ${suffix}`;
  return candidate.length <= maxBeforeExclusions ? candidate : shaped;
}

/**
 * Construct a Firecrawl `/v2/search` query string using `site:` / `-site:` operators
 * while strictly respecting Firecrawl's 500-character cap.
 */
export function buildFirecrawlQuery(
  baseQuery: string,
  plan: DiscoveryPlan,
  maxLength = 500,
): string {
  const shaped = shapeScopedQuery(baseQuery, plan).slice(0, maxLength);
  const exclusions = plan.excludeDomains
    .map((d) => `-site:${d.replace(/^\*\./, "")}`)
    .filter((clause) => clause.length < 80);
  const fittingExclusions = selectFittingClauses(
    exclusions,
    shaped.length,
    maxLength,
  );
  const reserve = fittingExclusions.reduce((sum, ex) => sum + 1 + ex.length, 0);
  let query = appendIncludeSites(
    shaped,
    plan.includeDomains,
    maxLength - reserve,
  );
  for (const ex of fittingExclusions) {
    if (query.length + 1 + ex.length <= maxLength) query += " " + ex;
  }
  return query.slice(0, maxLength);
}
