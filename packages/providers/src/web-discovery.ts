export {
  classifyCandidate,
  type CandidateClassification,
  type CandidateKind,
} from "./web-discovery/classify.js";
export {
  DEFAULT_WEB_SEARCH_SCOPES,
  domainPatternSchema,
  isLookalikeAtsHost,
  SCOPE_DOMAINS,
  urlMatchesDomainRule,
  webSearchScopeSchema,
  webSearchScopeStrategySchema,
  type WebSearchScope,
  type WebSearchScopeStrategy,
} from "./web-discovery/domains.js";
export {
  buildWebOpportunity,
  deriveWebPostingId,
} from "./web-discovery/opportunity.js";
export { planWebDiscoveryExecution } from "./web-discovery/execution-plan.js";
export {
  buildFirecrawlQuery,
  candidateMatchesPlan,
  isUrlAllowedByPlan,
  resolveDiscoveryPlan,
  resolvePerScopeDiscoveryPlans,
  shapeScopedQuery,
  type DiscoveryPlan,
} from "./web-discovery/plans.js";
