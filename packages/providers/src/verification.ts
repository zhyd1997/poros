import {
  type PublicationVerificationRequest,
  type PublicationVerificationResult,
  type PublicationVerifier,
} from "@workspace/core";
import type { HttpDependencies } from "./http.js";
import { extractPublicationMetadataFromHtml } from "./verification-extract.js";
import {
  isAllowedContentType,
  isSafePublicVerificationUrl,
  readBoundedText,
} from "./verification-ssrf.js";

const DEFAULT_MAX_VERIFICATION_BYTES = 512 * 1024;
const HARD_MAX_VERIFICATION_BYTES = 1024 * 1024;
const MAX_REDIRECT_HOPS = 2;

export interface PublicPageVerifierOptions extends HttpDependencies {
  readonly maxBytes?: number;
}

/**
 * Create an SSRF-hardened, bounded, deterministic public-page publication
 * verifier for opt-in verification of uncertain candidates.
 * Enforces HTTPS-only, private-network blocking, validated manual redirects,
 * Content-Type allowlist, byte caps, and abort-signal propagation.
 */
export function createPublicPagePublicationVerifier(
  deps: PublicPageVerifierOptions = {},
): PublicationVerifier {
  const fetchImpl = deps.fetch ?? fetch;
  const maxBytes = Math.min(
    HARD_MAX_VERIFICATION_BYTES,
    Math.max(4096, deps.maxBytes ?? DEFAULT_MAX_VERIFICATION_BYTES),
  );

  return {
    async verify(
      request: PublicationVerificationRequest,
    ): Promise<PublicationVerificationResult> {
      let currentUrl = isSafePublicVerificationUrl(request.url);
      if (!currentUrl) {
        return {
          status: "failed",
          requests: 0,
          listingAvailability: "unknown",
          errorCode: "invalid-request",
        };
      }

      let requests = 0;
      let response: Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (request.signal.aborted) {
          return {
            status: "failed",
            requests,
            listingAvailability: "unknown",
            errorCode: "cancelled",
          };
        }
        try {
          requests++;
          response = await fetchImpl(currentUrl.href, {
            method: "GET",
            headers: {
              Accept:
                "text/html,application/xhtml+xml,application/json,application/ld+json;q=0.9,*/*;q=0.1",
            },
            signal: request.signal,
            redirect: "manual",
            credentials: "omit",
          });
        } catch {
          return {
            status: "failed",
            requests,
            listingAvailability: "unknown",
            errorCode: request.signal.aborted ? "timeout" : "unavailable",
          };
        }

        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          const location = response.headers.get("location");
          if (!location || hop === MAX_REDIRECT_HOPS) {
            return {
              status: "failed",
              requests,
              listingAvailability: "unknown",
              errorCode: "invalid-response",
            };
          }
          let resolved: string;
          try {
            resolved = new URL(location, currentUrl.href).href;
          } catch {
            return {
              status: "failed",
              requests,
              listingAvailability: "unknown",
              errorCode: "invalid-response",
            };
          }
          const safeNext = isSafePublicVerificationUrl(resolved);
          if (!safeNext) {
            return {
              status: "failed",
              requests,
              listingAvailability: "unknown",
              errorCode: "invalid-request",
            };
          }
          currentUrl = safeNext;
          continue;
        }
        break;
      }

      if (!response) {
        return {
          status: "failed",
          requests,
          listingAvailability: "unknown",
          errorCode: "unavailable",
        };
      }

      if (response.status === 404 || response.status === 410) {
        void response.body?.cancel().catch(() => {});
        return {
          status: "unresolved",
          requests,
          listingAvailability: "removed",
          evidence: [
            {
              field: "listing_availability",
              excerpt: `http_status=${response.status}`,
              status: "confirmed",
            },
          ],
        };
      }

      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return {
          status: "failed",
          requests,
          listingAvailability: "unknown",
          errorCode:
            response.status === 429
              ? "rate-limited"
              : response.status === 401 || response.status === 403
                ? "unauthorized"
                : "unavailable",
        };
      }

      const contentType = response.headers.get("content-type");
      if (!isAllowedContentType(contentType)) {
        void response.body?.cancel().catch(() => {});
        return {
          status: "failed",
          requests,
          listingAvailability: "unknown",
          errorCode: "invalid-response",
        };
      }

      const body = await readBoundedText(response, maxBytes, request.signal);
      if (body === null) {
        return {
          status: "failed",
          requests,
          listingAvailability: "unknown",
          errorCode: request.signal.aborted ? "timeout" : "invalid-response",
        };
      }

      const extracted = extractPublicationMetadataFromHtml(
        body,
        contentType ?? "text/html",
        request.referenceTime,
      );
      return {
        ...extracted,
        requests,
      };
    },
  };
}

export { extractPublicationMetadataFromHtml } from "./verification-extract.js";
export { isSafePublicVerificationUrl } from "./verification-ssrf.js";
