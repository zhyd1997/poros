/**
 * Compatibility barrel for `@workspace/core` processing exports.
 * Implementation has been decomposed into `./processing/`.
 */
export { canonicalPostingUrl } from "./processing/canonical-url.js";
export { deduplicateJobs } from "./processing/deduplication.js";
export { evaluateNonTemporalFilters } from "./processing/filtering.js";
export {
  analyzeSourceCorroboration,
  type SourceCorroboration,
} from "./processing/identity.js";
export { processJobs } from "./processing/pipeline.js";
