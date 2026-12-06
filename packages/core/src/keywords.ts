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

export function tokenizeSearchQuery(query: string): string[] {
  const norm = normalize(query);
  if (!norm) return [];
  return [
    ...new Set(
      norm
        .split(/[\s,;/|()]+/)
        .map((t) => t.replace(/^[.:!?]+|[.:!?]+$/g, ""))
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
