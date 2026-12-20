import {
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  deriveRelativeTemporalWindow,
  type FieldState,
  type ListingAvailability,
  type PublicationVerificationResult,
} from "@workspace/core";
import { extractVisiblePublicationSignal } from "./extraction/temporal.js";
import { cleanText, normalizeIsoTimestamp, plainText } from "./http.js";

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

type ExtractedMetadata = Omit<PublicationVerificationResult, "requests">;
type EvidenceItem = { field: string; excerpt: string; status?: FieldState };

function publicationWindowFromNormalized(
  raw: string,
  normalized: { timestamp: string; dateOnly: boolean },
) {
  return normalized.dateOnly
    ? (createDateOnlyPublicationWindow(raw) ??
        createExactPublicationWindow(normalized.timestamp))
    : createExactPublicationWindow(normalized.timestamp);
}

function extractAtsJsonMetadata(body: string): ExtractedMetadata {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const firstPublished =
        typeof parsed.first_published === "string"
          ? normalizeIsoTimestamp(parsed.first_published)
          : null;
      if (firstPublished) {
        return {
          status: "verified",
          publishedAt: firstPublished.timestamp,
          publishedWindow: publicationWindowFromNormalized(
            String(parsed.first_published).trim(),
            firstPublished,
          ),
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

function extractJsonLdMetadata(
  body: string,
  referenceMs: number,
  evidence: EvidenceItem[],
): { result?: ExtractedMetadata; validThroughIso: string | null } {
  const jsonLdScriptPattern =
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let scriptMatch: RegExpExecArray | null;
  let scriptCount = 0;
  let validThroughIso: string | null = null;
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
        if (typeof node.datePosted !== "string") continue;
        const normalized = normalizeIsoTimestamp(node.datePosted);
        if (!normalized) continue;
        const rawDate = cleanText(node.datePosted);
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
          validThroughIso,
          result: {
            status: "verified",
            publishedAt: normalized.timestamp,
            publishedWindow: publicationWindowFromNormalized(
              rawDate,
              normalized,
            ),
            publishedState: "confirmed",
            listingAvailability: avail.availability,
            sourcePrecedence: "json-ld",
            evidence,
          },
        };
      }
    } catch {
      // Ignore malformed JSON-LD block and continue checking remaining blocks.
    }
  }
  return { validThroughIso };
}

function extractVisibleTimeMetadata(
  body: string,
  avail: { availability: ListingAvailability; evidence?: string },
  evidence: EvidenceItem[],
): ExtractedMetadata | null {
  const labeledTimePattern =
    /(?:date\s+posted|posted(?:\s+on)?|published(?:\s+on)?|发布时间|发布于)[^<]{0,40}<time\b[^>]*datetime=["']([^"']{8,40})["'][^>]*>/i;
  const timeMatch = labeledTimePattern.exec(body);
  if (!timeMatch) return null;
  const rawDt = cleanText(timeMatch[1]!);
  const normalized = normalizeIsoTimestamp(rawDt);
  if (!normalized) return null;
  evidence.push({
    field: "visible_published_date",
    excerpt: `time[datetime]=${rawDt}`,
    status: "inferred",
  });
  return {
    status: "verified",
    publishedAt: normalized.timestamp,
    publishedWindow: publicationWindowFromNormalized(rawDt, normalized),
    publishedState: "inferred",
    listingAvailability: avail.availability,
    sourcePrecedence: "visible-date",
    evidence,
  };
}

function extractVisibleSignalMetadata(
  visibleText: string,
  referenceMs: number,
  avail: { availability: ListingAvailability; evidence?: string },
  evidence: EvidenceItem[],
): ExtractedMetadata | null {
  const visibleSignal = extractVisiblePublicationSignal(visibleText);
  if (!visibleSignal) return null;
  if (visibleSignal.kind === "date-only") {
    const window = createDateOnlyPublicationWindow(visibleSignal.dateOnly);
    if (!window) return null;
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
  if (!Number.isFinite(referenceMs)) return null;
  const window = deriveRelativeTemporalWindow(
    visibleSignal.phrase,
    referenceMs,
  );
  if (window.precision === "unknown") return null;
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
): ExtractedMetadata {
  const referenceMs = Date.parse(referenceTime);
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType === "application/json") return extractAtsJsonMetadata(body);

  const evidence: EvidenceItem[] = [];
  const jsonLd = extractJsonLdMetadata(body, referenceMs, evidence);
  if (jsonLd.result) return jsonLd.result;

  const visibleText = plainText(body.slice(0, 64_000));
  const avail = detectAvailabilityFromText(
    visibleText,
    jsonLd.validThroughIso,
    referenceMs,
  );
  if (avail.evidence) {
    evidence.push({
      field: "listing_availability",
      excerpt: avail.evidence,
      status: "confirmed",
    });
  }

  return (
    extractVisibleTimeMetadata(body, avail, evidence) ??
    extractVisibleSignalMetadata(visibleText, referenceMs, avail, evidence) ?? {
      status: "unresolved",
      listingAvailability: avail.availability,
      ...(evidence.length > 0 ? { evidence } : {}),
    }
  );
}
