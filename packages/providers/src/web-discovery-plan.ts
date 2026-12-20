import type { CandidateClassification } from "./web-classify-types.js";
import { isLookalikeAtsHost } from "./web-classify-signals.js";
import {
  DEFAULT_WEB_SEARCH_SCOPES,
  SCOPE_DOMAINS,
  type DiscoveryPlan,
  type WebSearchScope,
} from "./web-discovery-types.js";

const OPEN_WEB_SCOPES = new Set<WebSearchScope>(["web", "career-sites"]);

/**
 * Resolve search scopes and domain allowlist/blocklist with deterministic precedence:
 * 1. Explicit `excludeDomains` always removes matching entries from `includeDomains`
 *    and is enforced locally on returned results.
 * 2. Explicit `includeDomains` overrides scope-derived domains (required when `"custom"`
 *    is selected).
 * 3. If no explicit `includeDomains` is given and any open-web scope (`"web"` or
 *    `"career-sites"`) is active, upstream search runs without a hard `includeDomains`
 *    allowlist so general web and career-site discovery are not restricted to ATS domains.
 * 4. Otherwise, curated domains for the selected domain-backed scopes are unioned in a
 *    single bounded list (no multi-request amplification).
 */
export function resolveDiscoveryPlan(input: {
  scopes?: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains?: string[];
  includeUncertainCandidates?: boolean;
}): DiscoveryPlan {
  const scopes: WebSearchScope[] =
    input.scopes && input.scopes.length > 0
      ? [...new Set(input.scopes)]
      : input.includeDomains && input.includeDomains.length > 0
        ? ["custom"]
        : [...DEFAULT_WEB_SEARCH_SCOPES];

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

  let effectiveInclude: string[] | undefined;
  if (explicitInclude && explicitInclude.length > 0) {
    effectiveInclude = explicitInclude.filter(
      (entry) =>
        !excludeDomains.some((ex) => domainPatternMatchesEntry(entry, ex)),
    );
    if (effectiveInclude.length === 0) {
      throw new TypeError(
        "All includeDomains entries were excluded by excludeDomains",
      );
    }
  } else if (!scopes.some((s) => OPEN_WEB_SCOPES.has(s))) {
    const union: string[] = [];
    for (const scope of scopes) {
      if (
        scope === "ats" ||
        scope === "job-boards" ||
        scope === "community" ||
        scope === "open-source"
      ) {
        for (const domain of SCOPE_DOMAINS[scope]) {
          if (
            !union.includes(domain) &&
            !excludeDomains.some((ex) => domainPatternMatchesEntry(domain, ex))
          ) {
            union.push(domain);
          }
        }
      }
    }
    if (union.length > 0) effectiveInclude = union;
  }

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

/**
 * Resolve independent discovery plans for `scopeStrategy: "per-scope"`.
 * Domain precedence:
 * 1. Explicit `excludeDomains` always removes matching entries from every unit and is
 *    enforced both upstream and locally.
 * 2. Explicit `includeDomains` is never bypassed: when set, every scope unit stays
 *    within the filtered explicit allowlist (and equivalent units are deduplicated).
 * 3. Without explicit `includeDomains`:
 *    - `ats`, `job-boards`, `community`, `open-source` each use their own curated
 *      domain list minus `excludeDomains`. If all curated domains of a scope are
 *      excluded, that scope is omitted rather than widened to the open web.
 *    - `career-sites` and `web` run without a curated domain allowlist so career pages
 *      and open web sources never silently inherit an ATS-only restriction.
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
  const configuredScopes = combined.scopes;
  const excludeDomains = combined.excludeDomains;
  const explicitInclude = combined.explicitIncludeDomains
    ? combined.includeDomains
    : undefined;
  const scopePlans = new Map<WebSearchScope, DiscoveryPlan>();

  for (const scope of configuredScopes) {
    let effectiveInclude: string[] | undefined;
    if (explicitInclude && explicitInclude.length > 0) {
      effectiveInclude = [...explicitInclude];
    } else if (
      scope === "ats" ||
      scope === "job-boards" ||
      scope === "community" ||
      scope === "open-source"
    ) {
      const filtered = SCOPE_DOMAINS[scope].filter(
        (domain) =>
          !excludeDomains.some((ex) => domainPatternMatchesEntry(domain, ex)),
      );
      if (filtered.length === 0) {
        // Never silently widen a domain-backed scope whose curated domains were all excluded.
        continue;
      }
      effectiveInclude = filtered;
    }

    scopePlans.set(scope, {
      scopes: [scope],
      ...(effectiveInclude ? { includeDomains: effectiveInclude } : {}),
      excludeDomains: [...excludeDomains],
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

  return { configuredScopes, scopePlans };
}

function splitDomainPattern(pattern: string): {
  host: string;
  pathPrefix: string;
} {
  const cleaned = pattern
    .toLowerCase()
    .replace(/^\*\./, "")
    .replace(/\/+$/, "");
  const slash = cleaned.indexOf("/");
  if (slash === -1) return { host: cleaned, pathPrefix: "" };
  return {
    host: cleaned.slice(0, slash),
    pathPrefix: cleaned.slice(slash),
  };
}

function hostMatches(hostname: string, targetHost: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === targetHost || lower.endsWith("." + targetHost);
}

function domainPatternMatchesEntry(entry: string, rule: string): boolean {
  const e = splitDomainPattern(entry);
  const r = splitDomainPattern(rule);
  if (!hostMatches(e.host, r.host)) return false;
  if (!r.pathPrefix) return true;
  return (
    e.pathPrefix === r.pathPrefix || e.pathPrefix.startsWith(r.pathPrefix + "/")
  );
}

export function urlMatchesDomainRule(url: URL, rule: string): boolean {
  const { host, pathPrefix } = splitDomainPattern(rule);
  if (!hostMatches(url.hostname, host)) return false;
  if (!pathPrefix) return true;
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  return pathname === pathPrefix || pathname.startsWith(pathPrefix + "/");
}

/**
 * Guard against spoofed/lookalike ATS domains such as
 * `job-boards.greenhouse.io.example.org` or `jobs.lever.co.evil.test`.
 */

export function isUrlAllowedByPlan(url: URL, plan: DiscoveryPlan): boolean {
  if (isLookalikeAtsHost(url.hostname)) return false;
  if (plan.excludeDomains.some((rule) => urlMatchesDomainRule(url, rule)))
    return false;
  if (plan.includeDomains && plan.includeDomains.length > 0) {
    return plan.includeDomains.some((rule) => urlMatchesDomainRule(url, rule));
  }
  return true;
}

export function candidateMatchesPlan(
  classification: CandidateClassification,
  plan: DiscoveryPlan,
): boolean {
  if (!classification.accepted) {
    if (
      classification.kind === "uncertain" &&
      plan.includeUncertainCandidates
    ) {
      return true;
    }
    return false;
  }
  if (
    plan.scopes.includes("web") ||
    plan.scopes.includes("custom") ||
    plan.explicitIncludeDomains
  ) {
    return true;
  }
  for (const scope of plan.scopes) {
    if (scope === "ats" && classification.isAtsPosting) return true;
    if (
      scope === "career-sites" &&
      (classification.originType === "career-site" ||
        classification.kind === "job-posting" ||
        classification.kind === "recruitment-post")
    )
      return true;
    if (
      scope === "job-boards" &&
      (classification.originType === "job-board" ||
        classification.kind === "job-posting")
    )
      return true;
    if (
      scope === "community" &&
      (classification.originType === "community" ||
        classification.kind === "recruitment-post" ||
        classification.kind === "freelance-opportunity")
    )
      return true;
    if (
      scope === "open-source" &&
      (classification.kind === "bounty" ||
        classification.kind === "paid-open-source")
    )
      return true;
  }
  return false;
}

export function resolveWebDiscoveryPlans(input: {
  scopes?: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains?: string[];
  includeUncertainCandidates?: boolean;
  scopeStrategy: "combined" | "per-scope";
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
