import { classifyCandidate } from "./web-classify.js";
import { isLookalikeAtsHost } from "./web-classify-signals.js";
import type {
  CandidateClassification,
  CandidateKind,
} from "./web-classify-types.js";

export { classifyCandidate };
export { isLookalikeAtsHost };
export type { CandidateClassification, CandidateKind };
export {
  DEFAULT_WEB_SEARCH_SCOPES,
  SCOPE_DOMAINS,
  domainPatternSchema,
  webSearchScopeSchema,
  webSearchScopeStrategySchema,
  type DiscoveryPlan,
  type WebSearchScope,
  type WebSearchScopeStrategy,
} from "./web-discovery-types.js";
export {
  candidateMatchesPlan,
  isUrlAllowedByPlan,
  resolveDiscoveryPlan,
  resolvePerScopeDiscoveryPlans,
  urlMatchesDomainRule,
} from "./web-discovery-plan.js";
export { buildWebOpportunity, deriveWebPostingId } from "./web-opportunity.js";
export {
  buildFirecrawlQuery,
  planWebDiscoveryExecution,
  shapeScopedQuery,
} from "./web-discovery-query.js";
