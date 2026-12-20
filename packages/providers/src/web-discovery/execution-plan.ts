import type {
  ProviderExecutionPlan,
  ProviderExecutionUnit,
  SearchQuery,
} from "@workspace/core";
import type { WebSearchScope, WebSearchScopeStrategy } from "./domains.js";
import { shapeScopedQuery, type DiscoveryPlan } from "./plans.js";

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

function createPlanDeduplicator(
  formatEffectiveQuery: (baseQuery: string, plan: DiscoveryPlan) => string,
) {
  const seenByRequest = new Map<string, Set<string>>();
  return (queryText: string, plan: DiscoveryPlan): boolean => {
    const reqKey = JSON.stringify([
      normalizeSignatureQuery(formatEffectiveQuery(queryText, plan)),
      [...(plan.includeDomains ?? [])].sort(),
      [...plan.excludeDomains].sort(),
    ]);
    const acceptance = planAcceptanceKey(plan);
    const seen = seenByRequest.get(reqKey);
    if (seen && (seen.has("any") || seen.has(acceptance))) return true;
    if (!seen) seenByRequest.set(reqKey, new Set([acceptance]));
    else seen.add(acceptance);
    return false;
  };
}

function buildCombinedUnits(
  queries: readonly SearchQuery[],
  combinedPlan: DiscoveryPlan,
  maxUnits: number,
  isDuplicate: (queryText: string, plan: DiscoveryPlan) => boolean,
): ProviderExecutionUnit[] {
  const units: ProviderExecutionUnit[] = [];
  for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
    if (units.length >= maxUnits) break;
    const query = queries[queryIndex]!;
    if (isDuplicate(query.text, combinedPlan)) continue;
    units.push({
      id: `combined:${queryIndex}`,
      priority: queryIndex,
      query,
      metadata: { strategy: "combined", queryIndex },
    });
  }
  return units;
}

function buildPerScopeUnits(
  queries: readonly SearchQuery[],
  scopePlans: ReadonlyMap<WebSearchScope, DiscoveryPlan>,
  maxUnits: number,
  isDuplicate: (queryText: string, plan: DiscoveryPlan) => boolean,
): ProviderExecutionUnit[] {
  const units: ProviderExecutionUnit[] = [];
  for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
    const query = queries[queryIndex]!;
    for (const [scope, scopePlan] of scopePlans.entries()) {
      if (units.length >= maxUnits) return units;
      if (isDuplicate(query.text, scopePlan)) continue;
      units.push({
        id: `${scope}:${queryIndex}`,
        group: scope,
        priority: queryIndex,
        query,
        metadata: { strategy: "per-scope", scope, queryIndex },
      });
    }
  }
  return units;
}

/**
 * Build bounded, deduplicated Core execution units for Exa and Firecrawl.
 */
export function planWebDiscoveryExecution(input: {
  strategy: WebSearchScopeStrategy;
  combinedPlan: DiscoveryPlan;
  scopePlans: ReadonlyMap<WebSearchScope, DiscoveryPlan>;
  queries: readonly SearchQuery[];
  maxUnits: number;
  formatEffectiveQuery?: (baseQuery: string, plan: DiscoveryPlan) => string;
}): ProviderExecutionPlan {
  const isDuplicate = createPlanDeduplicator(
    input.formatEffectiveQuery ?? shapeScopedQuery,
  );
  const units =
    input.strategy === "combined"
      ? buildCombinedUnits(
          input.queries,
          input.combinedPlan,
          input.maxUnits,
          isDuplicate,
        )
      : buildPerScopeUnits(
          input.queries,
          input.scopePlans,
          input.maxUnits,
          isDuplicate,
        );
  return {
    strategy: input.strategy,
    groups: [...input.combinedPlan.scopes],
    units,
  };
}
