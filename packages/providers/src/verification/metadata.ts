import {
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  deriveRelativeTemporalWindow,
  type FieldState,
  type ListingAvailability,
  type PublicationVerificationResult,
} from "@workspace/core";
import { extractVisiblePublicationSignal } from "../extraction/temporal.js";
import { cleanText, normalizeIsoTimestamp, plainText } from "../http.js";

type MetadataResult = Omit<PublicationVerificationResult, "requests">;
type EvidenceItem = { field: string; excerpt: string; status?: FieldState };

const LISTING_NOUN =
  "(?:job|role|position|opening|posting|opportunity|listing)(?:\\s+(?:posting|listing|opening|opportunity))?";
const EXPLICIT_CLOSED_SIGNAL = new RegExp(
  `(?:\\b(?:this\\s+${LISTING_NOUN}\\s+(?:is\\s+(?:now\\s+)?(?:closed|filled|expired|archived|cancelled|canceled|inactive)|has\\s+(?:been\\s+)?(?:closed|filled|cancelled|canceled|removed)|is\\s+no\\s+longer\\s+(?:available|open|active|accepting\\s+applications))|(?:position|role|job|opening|vacancy)\\s+(?:is\\s+|has\\s+been\\s+)?(?:closed|filled)|no\\s+longer\\s+accepting\\s+(?:applications|candidates|submissions)|applications?\\s+(?:are|is)\\s+(?:now\\s+)?closed)\\b|该(?:职位|岗位|招聘)?已(?:关闭|招满|下线|停止招聘)|已停止招聘|停止接收简历|停止投递)`,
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
const JSON_LD_SCRIPT =
  /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
const LABELED_TIME_ELEMENT =
  /(?:date\s+posted|posted(?:\s+on)?|published(?:\s+on)?|发布时间|发布于)[^<]{0,40}<time\b[^>]*datetime=["']([^"']{8,40})["'][^>]*>/i;

function buildWindow(
  rawDate: string,
  normalized: { timestamp: string; dateOnly: boolean },
) {
  return normalized.dateOnly
    ? (createDateOnlyPublicationWindow(rawDate) ??
        createExactPublicationWindow(normalized.timestamp))
    : createExactPublicationWindow(normalized.timestamp);
}

function isJobPostingType(rawType: unknown): boolean {
  if (typeof rawType === "string")
    return rawType.toLowerCase() === "jobposting";
  return (
    Array.isArray(rawType) &&
    rawType.some(
      (t) => typeof t === "string" && t.toLowerCase() === "jobposting",
    )
  );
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
  if (isJobPostingType(record["@type"])) out.push(record);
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
  const rules: readonly [RegExp, ListingAvailability][] = [
    [EXPLICIT_REMOVED_SIGNAL, "removed"],
    [EXPLICIT_EXPIRED_SIGNAL, "expired"],
    [EXPLICIT_CLOSED_SIGNAL, "closed"],
  ];
  for (const [pattern, availability] of rules) {
    const match = pattern.exec(text);
    if (match) return { availability, evidence: match[0].slice(0, 128) };
  }
  return { availability: "unknown" };
}

function extractAtsJsonMetadata(body: string): MetadataResult {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "unresolved", listingAvailability: "unknown" };
    }
    const raw = (parsed as Record<string, unknown>).first_published;
    const firstPublished =
      typeof raw === "string" ? normalizeIsoTimestamp(raw) : null;
    if (!firstPublished || typeof raw !== "string") {
      return { status: "unresolved", listingAvailability: "unknown" };
    }
    return {
      status: "verified",
      publishedAt: firstPublished.timestamp,
      publishedWindow: buildWindow(raw.trim(), firstPublished),
      publishedState: "confirmed",
      listingAvailability: "unknown",
      sourcePrecedence: "ats-metadata",
      evidence: [
        {
          field: "verified_published_at",
          excerpt: `ats.first_published=${cleanText(raw)}`,
          status: "confirmed",
        },
      ],
    };
  } catch {
    return { status: "unresolved", listingAvailability: "unknown" };
  }
}

function parseJsonLdPostings(body: string): Record<string, unknown>[] {
  const postings: Record<string, unknown>[] = [];
  const pattern = new RegExp(JSON_LD_SCRIPT.source, JSON_LD_SCRIPT.flags);
  let match: RegExpExecArray | null;
  let count = 0;
  while ((match = pattern.exec(body)) !== null && count < 12) {
    count++;
    const rawJson = match[1]?.trim();
    if (!rawJson || rawJson.length > 256 * 1024) continue;
    try {
      collectJobPostingNodes(JSON.parse(rawJson), postings);
    } catch {
      // Ignore malformed JSON-LD block and continue checking remaining blocks.
    }
  }
  return postings;
}

function extractJsonLdMetadata(
  body: string,
  referenceMs: number,
): { result?: MetadataResult; validThroughIso: string | null } {
  let validThroughIso: string | null = null;
  for (const node of parseJsonLdPostings(body)) {
    if (typeof node.validThrough === "string" && !validThroughIso) {
      validThroughIso =
        normalizeIsoTimestamp(node.validThrough)?.timestamp ?? null;
    }
    if (typeof node.datePosted !== "string") continue;
    const normalized = normalizeIsoTimestamp(node.datePosted);
    if (!normalized) continue;
    const rawDate = cleanText(node.datePosted);
    const avail = detectAvailabilityFromText(
      plainText(body.slice(0, 64_000)),
      validThroughIso,
      referenceMs,
    );
    const evidence: EvidenceItem[] = [
      {
        field: "verified_published_at",
        excerpt: `JobPosting.datePosted=${rawDate}`,
        status: "confirmed",
      },
      ...(avail.evidence
        ? [
            {
              field: "listing_availability",
              excerpt: avail.evidence,
              status: "confirmed" as const,
            },
          ]
        : []),
    ];
    return {
      validThroughIso,
      result: {
        status: "verified",
        publishedAt: normalized.timestamp,
        publishedWindow: buildWindow(rawDate, normalized),
        publishedState: "confirmed",
        listingAvailability: avail.availability,
        sourcePrecedence: "json-ld",
        evidence,
      },
    };
  }
  return { validThroughIso };
}

function extractVisibleMetadata(params: {
  body: string;
  visibleText: string;
  referenceMs: number;
  availability: ListingAvailability;
  evidence: EvidenceItem[];
}): MetadataResult | null {
  const { availability, evidence } = params;
  const timeMatch = LABELED_TIME_ELEMENT.exec(params.body);
  if (timeMatch) {
    const rawDt = cleanText(timeMatch[1]!);
    const normalized = normalizeIsoTimestamp(rawDt);
    if (normalized) {
      return {
        status: "verified",
        publishedAt: normalized.timestamp,
        publishedWindow: buildWindow(rawDt, normalized),
        publishedState: "inferred",
        listingAvailability: availability,
        sourcePrecedence: "visible-date",
        evidence: [
          ...evidence,
          {
            field: "visible_published_date",
            excerpt: `time[datetime]=${rawDt}`,
            status: "inferred",
          },
        ],
      };
    }
  }
  const signal = extractVisiblePublicationSignal(params.visibleText);
  if (!signal) return null;
  if (signal.kind === "date-only") {
    const window = createDateOnlyPublicationWindow(signal.dateOnly);
    if (!window) return null;
    return {
      status: "verified",
      publishedAt: `${signal.dateOnly}T00:00:00Z`,
      publishedWindow: window,
      publishedState: "inferred",
      listingAvailability: availability,
      sourcePrecedence: "visible-date",
      evidence: [
        ...evidence,
        {
          field: "visible_published_date",
          excerpt: signal.excerpt,
          status: "inferred",
        },
      ],
    };
  }
  if (!Number.isFinite(params.referenceMs)) return null;
  const window = deriveRelativeTemporalWindow(
    signal.phrase,
    params.referenceMs,
  );
  if (window.precision === "unknown") return null;
  return {
    status: "verified",
    publishedAt: null,
    publishedWindow: window,
    publishedState: "inferred",
    listingAvailability: availability,
    sourcePrecedence: "relative-evidence",
    evidence: [
      ...evidence,
      {
        field: "relative_posted_at",
        excerpt: signal.phrase,
        status: "inferred",
      },
    ],
  };
}

/**
 * Deterministically extract publication-date and listing-availability evidence
 * from untrusted HTML or structured ATS JSON following strict source precedence.
 */
export function extractPublicationMetadataFromHtml(
  body: string,
  contentType: string,
  referenceTime: string,
): MetadataResult {
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType === "application/json") return extractAtsJsonMetadata(body);

  const referenceMs = Date.parse(referenceTime);
  const jsonLd = extractJsonLdMetadata(body, referenceMs);
  if (jsonLd.result) return jsonLd.result;

  const visibleText = plainText(body.slice(0, 64_000));
  const avail = detectAvailabilityFromText(
    visibleText,
    jsonLd.validThroughIso,
    referenceMs,
  );
  const evidence: EvidenceItem[] = avail.evidence
    ? [
        {
          field: "listing_availability",
          excerpt: avail.evidence,
          status: "confirmed",
        },
      ]
    : [];

  const visible = extractVisibleMetadata({
    body,
    visibleText,
    referenceMs,
    availability: avail.availability,
    evidence,
  });
  if (visible) return visible;

  return {
    status: "unresolved",
    listingAvailability: avail.availability,
    ...(evidence.length > 0 ? { evidence } : {}),
  };
}
