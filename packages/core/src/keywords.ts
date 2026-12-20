import type { JobOpportunity } from "./result.js";

const MAX_SEARCHABLE_CONTENT_CHARS = 32_768;
const searchableContentStore = new WeakMap<object, string>();
const SEARCHABLE_SYMBOL = Symbol.for("poros.internal.searchableContent");

/**
 * Attach bounded internal searchable content (e.g. full plain-text description)
 * to a JobOpportunity without exposing raw full-text payloads in serialized
 * JSON result envelopes or persisting them to storage.
 */
export function attachSearchableContent(
  job: object,
  rawText: string | null | undefined,
): void {
  if (!rawText) return;
  const cleaned = rawText
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_SEARCHABLE_CONTENT_CHARS);
  if (!cleaned) return;
  searchableContentStore.set(job, cleaned);
  Object.defineProperty(job, SEARCHABLE_SYMBOL, {
    value: cleaned,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

export function getSearchableContent(job: object): string | null {
  const fromMap = searchableContentStore.get(job);
  if (fromMap) return fromMap;
  const fromSym = (job as Record<symbol, unknown>)[SEARCHABLE_SYMBOL];
  return typeof fromSym === "string" && fromSym.length > 0 ? fromSym : null;
}

export function transferSearchableContent(from: object, to: object): void {
  const content = getSearchableContent(from);
  if (content) attachSearchableContent(to, content);
}

function cleanSearchable(raw: string): string {
  return raw
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function collectSearchableCandidates(records: readonly JobOpportunity[]): {
  rawCandidates: string[];
  hadInternal: boolean;
} {
  const rawCandidates: string[] = [];
  let hadInternal = false;
  for (const record of records) {
    const internal = getSearchableContent(record);
    if (internal) {
      hadInternal = true;
      rawCandidates.push(internal);
    }
    if (!record.excerpt) continue;
    const cleanedExcerpt = cleanSearchable(record.excerpt);
    const alreadyInInternal =
      internal !== null &&
      normalize(internal).includes(normalize(cleanedExcerpt));
    if (cleanedExcerpt && !alreadyInInternal) {
      rawCandidates.push(cleanedExcerpt);
    }
  }
  return { rawCandidates, hadInternal };
}

function dedupeCandidates(rawCandidates: readonly string[]): string[] {
  const byNorm = new Map<string, string>();
  for (const raw of rawCandidates) {
    const cleaned = cleanSearchable(raw);
    const key = cleaned ? normalize(cleaned) : "";
    if (!key) continue;
    const existing = byNorm.get(key);
    const isBetter =
      !existing ||
      cleaned.length > existing.length ||
      (cleaned.length === existing.length && cleaned < existing);
    if (isBetter) byNorm.set(key, cleaned);
  }
  return [...byNorm.values()].sort(
    (a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0),
  );
}

function collectComplementarySegments(
  primary: string,
  others: readonly string[],
): string[] {
  let normCombined = normalize(primary);
  const complementary: string[] = [];
  for (const secondary of others) {
    const normSecondary = normalize(secondary);
    if (!normSecondary || normCombined.includes(normSecondary)) continue;
    const segments = secondary
      .split(/(?<=[.!?;。！？])\s+|\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const seg of segments.length ? segments : [secondary]) {
      const normSeg = normalize(seg);
      if (!normSeg || normCombined.includes(normSeg)) continue;
      complementary.push(seg);
      normCombined += " " + normSeg;
    }
  }
  return complementary;
}

function joinWithBudget(primary: string, complementaryText: string): string {
  if (
    primary.length + 1 + complementaryText.length <=
    MAX_SEARCHABLE_CONTENT_CHARS
  ) {
    return `${primary} ${complementaryText}`;
  }
  const reserved = Math.min(
    complementaryText.length,
    Math.floor(MAX_SEARCHABLE_CONTENT_CHARS / 4),
  );
  const compSlice = complementaryText.slice(0, reserved).trim();
  const primaryBudget =
    MAX_SEARCHABLE_CONTENT_CHARS -
    (compSlice.length > 0 ? compSlice.length + 1 : 0);
  const primarySlice = primary.slice(0, primaryBudget).trim();
  return [primarySlice, compSlice]
    .filter(Boolean)
    .join(" ")
    .slice(0, MAX_SEARCHABLE_CONTENT_CHARS);
}

/**
 * Merge bounded internal searchable content across deduplicated records
 * deterministically without duplicating equivalent descriptions or exceeding
 * the 32 KiB per-opportunity cap.
 */
export function mergeSearchableContents(
  records: readonly JobOpportunity[],
): string | null {
  const { rawCandidates, hadInternal } = collectSearchableCandidates(records);
  if (rawCandidates.length === 0) return null;
  const distinct = dedupeCandidates(rawCandidates);
  if (distinct.length === 0) return null;
  if (!hadInternal && distinct.length === 1) return null;

  const primary = distinct[0]!;
  if (distinct.length === 1) {
    return primary.slice(0, MAX_SEARCHABLE_CONTENT_CHARS);
  }
  const complementary = collectComplementarySegments(
    primary,
    distinct.slice(1),
  );
  if (complementary.length === 0) {
    return primary.slice(0, MAX_SEARCHABLE_CONTENT_CHARS);
  }
  return joinWithBudget(primary, complementary.join(" "));
}

const normalize = (raw: string) =>
  raw.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CJK_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

// Conservative bidirectional technical aliases (never ambiguous short acronyms).
const KEYWORD_ALIASES: Record<string, readonly string[]> = {
  go: ["go", "golang"],
  golang: ["golang", "go"],
  "next.js": ["next.js", "nextjs"],
  nextjs: ["nextjs", "next.js"],
  "node.js": ["node.js", "nodejs"],
  nodejs: ["nodejs", "node.js"],
  react: ["react", "react.js", "reactjs"],
  "react.js": ["react.js", "react", "reactjs"],
  reactjs: ["reactjs", "react", "react.js"],
  "vue.js": ["vue.js", "vue", "vuejs"],
  vuejs: ["vuejs", "vue", "vue.js"],
  postgres: ["postgres", "postgresql"],
  postgresql: ["postgresql", "postgres"],
  k8s: ["k8s", "kubernetes"],
  kubernetes: ["kubernetes", "k8s"],
};

function expandKeywordVariants(term: string): readonly string[] {
  const norm = normalize(term);
  return KEYWORD_ALIASES[norm] ?? [norm];
}

/**
 * Technical-symbol-aware token/phrase matcher:
 * - Preserves C++, C#, Go, React, Next.js, Node.js, TypeScript without regex `\b` failures
 * - Prevents substring false positives (`Go` will not match `Google` or `going`; `Java` will not match `JavaScript`; `C` will not match `CSS`)
 * - Supports CJK / Chinese matching without requiring ASCII whitespace boundaries
 */
export function matchesKeywordVariant(text: string, variant: string): boolean {
  if (!text || !variant) return false;
  if (CJK_PATTERN.test(variant)) {
    return text.includes(variant);
  }
  const escaped = escapeRegExp(variant).replace(/\\ /g, "\\s+");
  const pattern = new RegExp(
    `(?<![a-z0-9_+#.])(?:${escaped})(?![a-z0-9_+#])(?!\\.[a-z0-9])`,
    "i",
  );
  return pattern.test(text);
}

export function matchesKeyword(
  normalizedText: string,
  keyword: string,
): boolean {
  const norm = normalize(keyword);
  if (!norm) return false;
  for (const variant of expandKeywordVariants(norm)) {
    if (matchesKeywordVariant(normalizedText, variant)) return true;
  }
  return false;
}

export function buildJobSearchableText(job: JobOpportunity): string {
  const internal = getSearchableContent(job);
  return normalize(
    [
      job.title,
      job.company,
      internal ?? job.excerpt,
      internal && job.excerpt && !internal.includes(job.excerpt)
        ? job.excerpt
        : null,
      ...(job.requiredSkills ?? []),
      ...(job.locations ?? []),
      ...(job.geoRestrictions ?? []),
      ...(job.geoEligibility?.originalWording ?? []),
    ]
      .filter(Boolean)
      .join(" "),
  );
}

const EDGE_PUNCTUATION = new Set([".", ":", "!", "?"]);

/** Strip leading/trailing `. : ! ?` without regex (avoids ReDoS on long `!` runs). */
function stripEdgePunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && EDGE_PUNCTUATION.has(token[start]!)) start += 1;
  while (end > start && EDGE_PUNCTUATION.has(token[end - 1]!)) end -= 1;
  return token.slice(start, end);
}

export function tokenizeSearchQuery(query: string): string[] {
  const norm = normalize(query);
  if (!norm) return [];
  return [
    ...new Set(
      norm
        .split(/[\s,;/|()]+/)
        .map((t) => stripEdgePunctuation(t))
        .filter(Boolean),
    ),
  ];
}

export function scoreTermMatches(
  terms: readonly string[],
  normalizedText: string,
): number {
  if (!terms.length || !normalizedText) return 0;
  let score = 0;
  for (const term of terms) {
    if (matchesKeyword(normalizedText, term)) {
      score += 1;
    } else if (
      term.length >= 4 &&
      !CJK_PATTERN.test(term) &&
      normalizedText.includes(term)
    ) {
      score += 0.45;
    }
  }
  return score / terms.length;
}
