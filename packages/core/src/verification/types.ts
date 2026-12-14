import type {
  FieldState,
  JobOpportunity,
  ListingAvailability,
  SearchError,
} from "../result.js";
import type { PublicationWindow } from "../temporal.js";

export interface PublicationVerificationPolicy {
  readonly enabled?: boolean;
  /** Maximum number of outbound verification requests per search execution (default 3, hard max 10). */
  readonly maxRequests?: number;
  /** Per-verification-request timeout in milliseconds (default 4000, clamped to remaining deadline). */
  readonly timeoutMs?: number;
}

export interface PublicationVerificationRequest {
  readonly url: string;
  readonly job: JobOpportunity;
  readonly referenceTime: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface PublicationVerificationResult {
  readonly status: "verified" | "unresolved" | "failed";
  readonly requests: number;
  readonly publishedAt?: string | null;
  readonly publishedWindow?: PublicationWindow;
  readonly publishedState?: FieldState;
  readonly listingAvailability?: ListingAvailability;
  readonly sourcePrecedence?:
    | "ats-metadata"
    | "json-ld"
    | "visible-date"
    | "relative-evidence";
  readonly evidence?: readonly {
    field: string;
    excerpt: string;
    status?: FieldState;
  }[];
  readonly errorCode?: SearchError["code"];
}

export interface PublicationVerifier {
  verify(
    request: PublicationVerificationRequest,
  ): Promise<PublicationVerificationResult>;
}
