import {
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  deriveRelativeTemporalWindow,
  type FieldState,
  type ListingAvailability,
  type PublicationVerificationRequest,
  type PublicationVerificationResult,
  type PublicationVerifier,
} from "@workspace/core";
import { extractVisiblePublicationSignal } from "./extraction/temporal.js";
import {
  cleanText,
  normalizeIsoTimestamp,
  plainText,
  type HttpDependencies,
} from "./http.js";

const DEFAULT_MAX_VERIFICATION_BYTES = 512 * 1024;
const HARD_MAX_VERIFICATION_BYTES = 1024 * 1024;
const MAX_REDIRECT_HOPS = 2;

const ALLOWED_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "application/json",
  "application/ld+json",
  "text/plain",
];

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "ip6-localhost",
  "ip6-loopback",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".localdomain",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
];

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NUMERIC_OR_HEX_HOST = /^(?:0x[0-9a-f]+|\d+)$/i;

// Allow compound nouns like "job posting" / "role listing" without the short
// alternative "job" consuming the first token and failing the following verb.
const LISTING_NOUN =
  "(?:job|role|position|opening|posting|opportunity|listing)(?:\\s+(?:posting|listing|opening|opportunity))?";

const EXPLICIT_CLOSED_SIGNAL = new RegExp(
  `(?:\\b(?:this\\s+${LISTING_NOUN}\\s+(?:is\\s+(?:now\\s+)?(?:closed|filled|archived|cancelled|canceled|inactive)|has\\s+(?:been\\s+)?(?:closed|filled|cancelled|canceled|removed)|is\\s+no\\s+longer\\s+(?:available|open|active|accepting\\s+applications))|(?:position|role|job|opening|vacancy)\\s+(?:is\\s+|has\\s+been\\s+)?(?:closed|filled)|no\\s+longer\\s+accepting\\s+(?:applications|candidates|submissions)|applications?\\s+(?:are|is)\\s+(?:now\\s+)?closed)\\b|该(?:职位|岗位|招聘)?已(?:关闭|招满|下线|停止招聘)|已停止招聘|停止接收简历|停止投递)`,
  "i",
);

const EXPLICIT_EXPIRED_SIGNAL = new RegExp(
  `(?:\\b(?:this\\s+${LISTING_NOUN}\\s+(?:has\\s+)?expired|(?:position|role|job|opening|vacancy|posting)\\s+(?:is\\s+|has\\s+)?expired)\\b|该(?:职位|岗位|招聘)?已(?:过期|失效))`,
  "i",
);

const EXPLICIT_REMOVED_SIGNAL = new RegExp(
  `(?:\\b(?:this\\s+${LISTING_NOUN}\\s+(?:was|has\\s+been)\\s+(?:removed|deleted)|job\\s+not\\s+found|posting\\s+not\\s+found)\\b|该(?:职位|岗位)?已(?:删除|下架))`,
  "i",
);

/**
 * Strict SSRF guard for optional public-page publication verification.
 * Permits only public HTTPS URLs on the default port without credentials,
 * IP literals, loopback, private, link-local, or internal hostnames.
 */
export function isSafePublicVerificationUrl(raw: string): URL | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || url.port) return null;

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".")) return null;
  if (host.startsWith("[") || host.includes(":")) return null;
  if (IPV4_LITERAL.test(host) || NUMERIC_OR_HEX_HOST.test(host)) return null;
  if (BLOCKED_HOSTNAMES.has(host)) return null;
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return null;
  }
  if (
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      host,
    )
  ) {
    return null;
  }
  return url;
}

function isAllowedContentType(header: string | null): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_CONTENT_TYPES.includes(mediaType);
}

async function readBoundedText(
  response: Response,
  byteLimit: number,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder("utf-8", { fatal: false });
  try {
    for (;;) {
      if (signal.aborted) {
        void reader.cancel().catch(() => {});
        return null;
      }
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > byteLimit) {
        // Take the prefix within byteLimit so oversized HTML pages still yield <head> JSON-LD safely.
        const allowed = value.byteLength - (bytes - byteLimit);
        if (allowed > 0) {
          text += decoder.decode(value.subarray(0, allowed), { stream: false });
        }
        await reader.cancel().catch(() => {});
        return text;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch {
    void reader.cancel().catch(() => {});
    return null;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader already released.
    }
  }
}

function collectJobPostingNodes(
  value: unknown,
  out: Record<string, unknown>[],
  depth = 0,
): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectJobPostingNodes(item, out, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  const rawType = record["@type"];
  const isJobPosting =
    (typeof rawType === "string" && rawType.toLowerCase() === "jobposting") ||
    (Array.isArray(rawType) &&
      rawType.some(
        (t) => typeof t === "string" && t.toLowerCase() === "jobposting",
      ));
  if (isJobPosting) {
    out.push(record);
  }
  if (Array.isArray(record["@graph"])) {
    collectJobPostingNodes(record["@graph"], out, depth + 1);
  }
}

function detectAvailabilityFromText(
  text: string,
  validThroughIso: string | null,
  referenceMs: number,
): { availability: ListingAvailability; evidence?: string } {
  if (validThroughIso) {
    const validMs = Date.parse(validThroughIso);
    if (
      Number.isFinite(validMs) &&
      Number.isFinite(referenceMs) &&
      validMs < referenceMs
    ) {
      return {
        availability: "expired",
        evidence: `JobPosting.validThrough=${validThroughIso}`,
      };
    }
  }
  if (EXPLICIT_REMOVED_SIGNAL.test(text)) {
    return {
      availability: "removed",
      evidence: EXPLICIT_REMOVED_SIGNAL.exec(text)?.[0]?.slice(0, 128),
    };
  }
  if (EXPLICIT_EXPIRED_SIGNAL.test(text)) {
    return {
      availability: "expired",
      evidence: EXPLICIT_EXPIRED_SIGNAL.exec(text)?.[0]?.slice(0, 128),
    };
  }
  if (EXPLICIT_CLOSED_SIGNAL.test(text)) {
    return {
      availability: "closed",
      evidence: EXPLICIT_CLOSED_SIGNAL.exec(text)?.[0]?.slice(0, 128),
    };
  }
  // HTTP 200 without explicit inactive evidence does NOT prove a job is open.
  return { availability: "unknown" };
}

/**
 * Deterministically extract publication-date and listing-availability evidence
 * from untrusted HTML or structured ATS JSON following strict source precedence:
 * 1. Authoritative ATS JSON (`first_published`)
 * 2. Official job-page JSON-LD `JobPosting.datePosted` (and `validThrough`)
 * 3. Visible publication-date elements (`<time datetime="...">` with posted context or labeled date text)
 * 4. Visible relative publication phrases
 * 5. Unknown / unresolved
 */
export function extractPublicationMetadataFromHtml(
  body: string,
  contentType: string,
  referenceTime: string,
): Omit<PublicationVerificationResult, "requests"> {
  const referenceMs = Date.parse(referenceTime);
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";

  // 1. Authoritative structured ATS JSON (e.g., Greenhouse public job JSON)
  if (mediaType === "application/json") {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const firstPublished =
          typeof parsed.first_published === "string"
            ? normalizeIsoTimestamp(parsed.first_published)
            : null;
        if (firstPublished) {
          const window = firstPublished.dateOnly
            ? (createDateOnlyPublicationWindow(
                String(parsed.first_published).trim(),
              ) ?? createExactPublicationWindow(firstPublished.timestamp))
            : createExactPublicationWindow(firstPublished.timestamp);
          return {
            status: "verified",
            publishedAt: firstPublished.timestamp,
            publishedWindow: window,
            publishedState: "confirmed",
            listingAvailability: "unknown",
            sourcePrecedence: "ats-metadata",
            evidence: [
              {
                field: "verified_published_at",
                excerpt: `ats.first_published=${cleanText(String(parsed.first_published))}`,
                status: "confirmed",
              },
            ],
          };
        }
      }
    } catch {
      return { status: "unresolved", listingAvailability: "unknown" };
    }
    return { status: "unresolved", listingAvailability: "unknown" };
  }

  const evidence: { field: string; excerpt: string; status?: FieldState }[] =
    [];
  let validThroughIso: string | null = null;

  // 2. Official JSON-LD JobPosting.datePosted
  const jsonLdScriptPattern =
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let scriptMatch: RegExpExecArray | null;
  let scriptCount = 0;
  while (
    (scriptMatch = jsonLdScriptPattern.exec(body)) !== null &&
    scriptCount < 12
  ) {
    scriptCount++;
    const rawJson = scriptMatch[1]?.trim();
    if (!rawJson || rawJson.length > 256 * 1024) continue;
    try {
      const parsed = JSON.parse(rawJson);
      const postings: Record<string, unknown>[] = [];
      collectJobPostingNodes(parsed, postings);
      for (const node of postings) {
        if (typeof node.validThrough === "string" && !validThroughIso) {
          const parsedValid = normalizeIsoTimestamp(node.validThrough);
          if (parsedValid) validThroughIso = parsedValid.timestamp;
        }
        if (typeof node.datePosted === "string") {
          const normalized = normalizeIsoTimestamp(node.datePosted);
          if (normalized) {
            const rawDate = cleanText(node.datePosted);
            const window = normalized.dateOnly
              ? (createDateOnlyPublicationWindow(rawDate) ??
                createExactPublicationWindow(normalized.timestamp))
              : createExactPublicationWindow(normalized.timestamp);
            const visibleText = plainText(body.slice(0, 64_000));
            const avail = detectAvailabilityFromText(
              visibleText,
              validThroughIso,
              referenceMs,
            );
            evidence.push({
              field: "verified_published_at",
              excerpt: `JobPosting.datePosted=${rawDate}`,
              status: "confirmed",
            });
            if (avail.evidence) {
              evidence.push({
                field: "listing_availability",
                excerpt: avail.evidence,
                status: "confirmed",
              });
            }
            return {
              status: "verified",
              publishedAt: normalized.timestamp,
              publishedWindow: window,
              publishedState: "confirmed",
              listingAvailability: avail.availability,
              sourcePrecedence: "json-ld",
              evidence,
            };
          }
        }
      }
    } catch {
      // Ignore malformed JSON-LD block and continue checking remaining blocks.
    }
  }

  // 3. Visible <time datetime="..."> near publication label
  const labeledTimePattern =
    /(?:date\s+posted|posted(?:\s+on)?|published(?:\s+on)?|发布时间|发布于)[^<]{0,40}<time\b[^>]*datetime=["']([^"']{8,40})["'][^>]*>/i;
  const visibleText = plainText(body.slice(0, 64_000));
  const avail = detectAvailabilityFromText(
    visibleText,
    validThroughIso,
    referenceMs,
  );
  if (avail.evidence) {
    evidence.push({
      field: "listing_availability",
      excerpt: avail.evidence,
      status: "confirmed",
    });
  }

  const timeMatch = labeledTimePattern.exec(body);
  if (timeMatch) {
    const rawDt = cleanText(timeMatch[1]!);
    const normalized = normalizeIsoTimestamp(rawDt);
    if (normalized) {
      const window = normalized.dateOnly
        ? (createDateOnlyPublicationWindow(rawDt) ??
          createExactPublicationWindow(normalized.timestamp))
        : createExactPublicationWindow(normalized.timestamp);
      evidence.push({
        field: "visible_published_date",
        excerpt: `time[datetime]=${rawDt}`,
        status: "inferred",
      });
      return {
        status: "verified",
        publishedAt: normalized.timestamp,
        publishedWindow: window,
        publishedState: "inferred",
        listingAvailability: avail.availability,
        sourcePrecedence: "visible-date",
        evidence,
      };
    }
  }

  // 4. Visible publication-date or relative phrase in listing body text
  const visibleSignal = extractVisiblePublicationSignal(visibleText);
  if (visibleSignal) {
    if (visibleSignal.kind === "date-only") {
      const window = createDateOnlyPublicationWindow(visibleSignal.dateOnly);
      if (window) {
        evidence.push({
          field: "visible_published_date",
          excerpt: visibleSignal.excerpt,
          status: "inferred",
        });
        return {
          status: "verified",
          publishedAt: `${visibleSignal.dateOnly}T00:00:00Z`,
          publishedWindow: window,
          publishedState: "inferred",
          listingAvailability: avail.availability,
          sourcePrecedence: "visible-date",
          evidence,
        };
      }
    } else if (Number.isFinite(referenceMs)) {
      const window = deriveRelativeTemporalWindow(
        visibleSignal.phrase,
        referenceMs,
      );
      if (window.precision !== "unknown") {
        evidence.push({
          field: "relative_posted_at",
          excerpt: visibleSignal.phrase,
          status: "inferred",
        });
        return {
          status: "verified",
          publishedAt: null,
          publishedWindow: window,
          publishedState: "inferred",
          listingAvailability: avail.availability,
          sourcePrecedence: "relative-evidence",
          evidence,
        };
      }
    }
  }

  return {
    status: "unresolved",
    listingAvailability: avail.availability,
    ...(evidence.length > 0 ? { evidence } : {}),
  };
}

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
