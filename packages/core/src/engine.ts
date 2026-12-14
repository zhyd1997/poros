/**
 * Compatibility barrel for `@workspace/core` engine exports.
 * Implementation has been decomposed into `./engine/`, `./scheduler/`,
 * `./verification/`, and `./expansion/`.
 */
export { SearchEngine } from "./engine/search-engine.js";
export type { SearchClock } from "./engine/search-clock.js";
export type { SearchOptions } from "./engine/search-context.js";
export type {
  PublicationVerificationPolicy,
  PublicationVerificationRequest,
  PublicationVerificationResult,
  PublicationVerifier,
} from "./verification/publication.js";
