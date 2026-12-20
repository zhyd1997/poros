import type {
  ProviderExecutionPlan,
  ProviderExecutionUnit,
  SearchQuery,
} from "@workspace/core";
import { cleanText } from "./http.js";
import type {
  DiscoveryPlan,
  WebSearchScope,
  WebSearchScopeStrategy,
} from "./web-discovery-types.js";

const CAREER_SITE_QUERY_HINT = /\b(?:careers?|job\s+openings?|jobs?)\b/i;
const COMMUNITY_QUERY_HINT =
  /\b(?:hiring|freelance|contractor|contract|referral)\b|(?:招聘|诚聘|急招|内推|招人|外包)/i;
const PAID_OSS_QUERY_HINT =
  /\b(?:bounty|bounties|grant|grants|fellowship|paid\s+open[- ]?source|stipend)\b|(?:悬赏|赏金|付费开源|开源资助)/i;

/**
 * Shape query phrasing lightly and deterministically while preserving search intent.
 * - In `combined` mode, preserves existing open-web shaping behavior unchanged.
 * - In `per-scope` mode, applies minimal scope-appropriate hints only when the
 *   original query does not already express them.
 */
export function shapeScopedQuery(
  baseQuery: string,
  plan: DiscoveryPlan,
): string {
  const trimmed = cleanText(baseQuery);
  if (plan.scopeStrategy === "per-scope" && plan.requestedScope) {
    switch (plan.requestedScope) {
      case "career-sites":
        return CAREER_SITE_QUERY_HINT.test(trimmed)
          ? trimmed
          : `${trimmed} job opening careers`;
      case "community":
        return COMMUNITY_QUERY_HINT.test(trimmed)
          ? trimmed
          : `${trimmed} hiring`;
      case "open-source":
        return PAID_OSS_QUERY_HINT.test(trimmed)
          ? trimmed
          : `${trimmed} paid open source bounty grant`;
      case "ats":
      case "job-boards":
      case "web":
      case "custom":
        return trimmed;
    }
  }
  if (plan.includeDomains && plan.includeDomains.length > 0) return trimmed;
  if (plan.scopes.includes("web")) return trimmed;
  if (plan.scopes.length === 1 && plan.scopes[0] === "career-sites") {
    return `${trimmed} job opening careers`;
  }
  if (plan.scopes.includes("open-source") && !plan.scopes.includes("ats")) {
    return `${trimmed} paid open source bounty grant`;
  }
  return trimmed;
}

/**
 * Construct a Firecrawl `/v2/search` query string using documented `site:` /
 * `-site:` operators while strictly respecting Firecrawl's 500-character query cap.
 * Reserves room for explicit `-site:` exclusions so exclusions are never dropped
 * behind long domain allowlists.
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

  const fittingExclusions: string[] = [];
  let exclusionReserve = 0;
  for (const ex of exclusions) {
    if (shaped.length + exclusionReserve + 1 + ex.length <= maxLength) {
      fittingExclusions.push(ex);
      exclusionReserve += 1 + ex.length;
    }
  }

  const maxBeforeExclusions = maxLength - exclusionReserve;
  let query = shaped;
  if (plan.includeDomains && plan.includeDomains.length > 0) {
    const clauses: string[] = [];
    for (const domain of plan.includeDomains) {
      const clause = `site:${domain.replace(/^\*\./, "")}`;
      const candidate =
        clauses.length === 0
          ? `${shaped} ${clause}`
          : `${shaped} (${[...clauses, clause].join(" OR ")})`;
      if (candidate.length > maxBeforeExclusions) break;
      clauses.push(clause);
    }
    if (clauses.length === 1) {
      const candidate = `${shaped} ${clauses[0]}`;
      if (candidate.length <= maxBeforeExclusions) query = candidate;
    } else if (clauses.length > 1) {
      const candidate = `${shaped} (${clauses.join(" OR ")})`;
      if (candidate.length <= maxBeforeExclusions) query = candidate;
    }
  }

  for (const ex of fittingExclusions) {
    if (query.length + 1 + ex.length <= maxLength) {
      query += " " + ex;
    }
  }
  return query.slice(0, maxLength);
}

function normalizeSignatureQuery(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function planAcceptanceKey(plan: DiscoveryPlan): string {
  if (
    plan.scopes.includes("web") ||
    plan.scopes.includes("custom") ||
    plan.explicitIncludeDomains
  ) {
    return "any";
  }
  return [...plan.scopes].sort().join(",");
}

/**
 * Build bounded, deduplicated Core execution units for Exa and Firecrawl.
 * - `combined`: one unit per distinct query variant (preserves v0.1.2 behavior).
 * - `per-scope`: Round-1 original query across all configured scopes before Round-2+
 *   expanded variants, deduplicating equivalent effective discovery requests.
 */
export function planWebDiscoveryExecution(input: {
  strategy: WebSearchScopeStrategy;
  combinedPlan: DiscoveryPlan;
  scopePlans: ReadonlyMap<WebSearchScope, DiscoveryPlan>;
  queries: readonly SearchQuery[];
  maxUnits: number;
  formatEffectiveQuery?: (baseQuery: string, plan: DiscoveryPlan) => string;
}): ProviderExecutionPlan {
  const {
    strategy,
    combinedPlan,
    scopePlans,
    queries,
    maxUnits,
    formatEffectiveQuery = shapeScopedQuery,
  } = input;

  const units: ProviderExecutionUnit[] = [];
  const seenByRequest = new Map<string, Set<string>>();
  const isDuplicatePlan = (queryText: string, plan: DiscoveryPlan): boolean => {
    const reqKey = JSON.stringify([
      normalizeSignatureQuery(formatEffectiveQuery(queryText, plan)),
      [...(plan.includeDomains ?? [])].sort(),
      [...plan.excludeDomains].sort(),
    ]);
    const acceptance = planAcceptanceKey(plan);
    const seenAcceptances = seenByRequest.get(reqKey);
    if (
      seenAcceptances &&
      (seenAcceptances.has("any") || seenAcceptances.has(acceptance))
    ) {
      return true;
    }
    if (!seenAcceptances) {
      seenByRequest.set(reqKey, new Set([acceptance]));
    } else {
      seenAcceptances.add(acceptance);
    }
    return false;
  };

  if (strategy === "combined") {
    for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
      if (units.length >= maxUnits) break;
      const query = queries[queryIndex]!;
      if (isDuplicatePlan(query.text, combinedPlan)) continue;
      units.push({
        id: `combined:${queryIndex}`,
        priority: queryIndex,
        query,
        metadata: { strategy: "combined", queryIndex },
      });
    }
    return {
      strategy: "combined",
      groups: [...combinedPlan.scopes],
      units,
    };
  }

  for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
    const query = queries[queryIndex]!;
    for (const [scope, scopePlan] of scopePlans.entries()) {
      if (units.length >= maxUnits) break;
      if (isDuplicatePlan(query.text, scopePlan)) continue;
      units.push({
        id: `${scope}:${queryIndex}`,
        group: scope,
        priority: queryIndex,
        query,
        metadata: { strategy: "per-scope", scope, queryIndex },
      });
    }
  }

  return {
    strategy: "per-scope",
    groups: [...combinedPlan.scopes],
    units,
  };
}
