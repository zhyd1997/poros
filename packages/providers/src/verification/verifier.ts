import type {
  PublicationVerificationRequest,
  PublicationVerificationResult,
  PublicationVerifier,
} from "@workspace/core";
import type { HttpDependencies } from "../http.js";
import { extractPublicationMetadataFromHtml } from "./metadata.js";
import {
  isAllowedContentType,
  isSafePublicVerificationUrl,
  readBoundedText,
} from "./url-guard.js";

const DEFAULT_MAX_VERIFICATION_BYTES = 512 * 1024;
const HARD_MAX_VERIFICATION_BYTES = 1024 * 1024;
const MAX_REDIRECT_HOPS = 2;

export interface PublicPageVerifierOptions extends HttpDependencies {
  readonly maxBytes?: number;
}

type FailedVerification = PublicationVerificationResult & { status: "failed" };

function failVerification(
  requests: number,
  errorCode: NonNullable<PublicationVerificationResult["errorCode"]>,
): FailedVerification {
  return {
    status: "failed",
    requests,
    listingAvailability: "unknown",
    errorCode,
  };
}

function resolveRedirectUrl(
  response: Response,
  currentUrl: URL,
  hop: number,
  requests: number,
): URL | FailedVerification {
  void response.body?.cancel().catch(() => {});
  const location = response.headers.get("location");
  if (!location || hop === MAX_REDIRECT_HOPS) {
    return failVerification(requests, "invalid-response");
  }
  let resolved: string;
  try {
    resolved = new URL(location, currentUrl.href).href;
  } catch {
    return failVerification(requests, "invalid-response");
  }
  return (
    isSafePublicVerificationUrl(resolved) ??
    failVerification(requests, "invalid-request")
  );
}

async function fetchWithSafeRedirects(
  fetchImpl: typeof fetch,
  initialUrl: URL,
  signal: AbortSignal,
): Promise<
  | { ok: true; response: Response; requests: number }
  | { ok: false; result: FailedVerification }
> {
  let currentUrl = initialUrl;
  let requests = 0;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (signal.aborted) {
      return { ok: false, result: failVerification(requests, "cancelled") };
    }
    let response: Response;
    try {
      requests++;
      response = await fetchImpl(currentUrl.href, {
        method: "GET",
        headers: {
          Accept:
            "text/html,application/xhtml+xml,application/json,application/ld+json;q=0.9,*/*;q=0.1",
        },
        signal,
        redirect: "manual",
        credentials: "omit",
      });
    } catch {
      return {
        ok: false,
        result: failVerification(
          requests,
          signal.aborted ? "timeout" : "unavailable",
        ),
      };
    }
    if (response.status >= 300 && response.status < 400) {
      const next = resolveRedirectUrl(response, currentUrl, hop, requests);
      if (!(next instanceof URL)) return { ok: false, result: next };
      currentUrl = next;
      continue;
    }
    return { ok: true, response, requests };
  }
  return { ok: false, result: failVerification(requests, "unavailable") };
}

function mapNonOkResponse(
  response: Response,
  requests: number,
): PublicationVerificationResult {
  void response.body?.cancel().catch(() => {});
  if (response.status === 404 || response.status === 410) {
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
  const errorCode =
    response.status === 429
      ? "rate-limited"
      : response.status === 401 || response.status === 403
        ? "unauthorized"
        : "unavailable";
  return failVerification(requests, errorCode);
}

/**
 * Create an SSRF-hardened, bounded, deterministic public-page publication
 * verifier for opt-in verification of uncertain candidates.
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
      const initialUrl = isSafePublicVerificationUrl(request.url);
      if (!initialUrl) return failVerification(0, "invalid-request");

      const fetched = await fetchWithSafeRedirects(
        fetchImpl,
        initialUrl,
        request.signal,
      );
      if (!fetched.ok) return fetched.result;
      const { response, requests } = fetched;
      if (!response.ok) return mapNonOkResponse(response, requests);

      const contentType = response.headers.get("content-type");
      if (!isAllowedContentType(contentType)) {
        void response.body?.cancel().catch(() => {});
        return failVerification(requests, "invalid-response");
      }
      const body = await readBoundedText(response, maxBytes, request.signal);
      if (body === null) {
        return failVerification(
          requests,
          request.signal.aborted ? "timeout" : "invalid-response",
        );
      }
      return {
        ...extractPublicationMetadataFromHtml(
          body,
          contentType ?? "text/html",
          request.referenceTime,
        ),
        requests,
      };
    },
  };
}
