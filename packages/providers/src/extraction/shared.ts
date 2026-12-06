import type { JobOpportunity } from "@workspace/core";
import { cleanText } from "../http.js";

export interface SkillDictionaryEntry {
  readonly pattern: RegExp;
  readonly label: string;
}

export interface ExtractionInput {
  title?: string | null;
  text?: string | null;
  locationText?: string | null;
}

export interface ExtractionOptions {
  /** Additional domain-specific skill matchers appended to the default dictionary. */
  extraSkills?: readonly SkillDictionaryEntry[];
  /** Replace the default skill dictionary entirely when provided. */
  skillDictionary?: readonly SkillDictionaryEntry[];
}

export interface ExtractionContext {
  title: string;
  body: string;
  locationText: string;
  combined: string;
}

export function createExtractionContext(
  job: JobOpportunity,
  input: ExtractionInput,
): ExtractionContext {
  const title = cleanText(input.title ?? job.title ?? "");
  const body = cleanText(input.text ?? "");
  const locationText = cleanText(input.locationText ?? "");
  const combined = [title, locationText, body].filter(Boolean).join(" ");
  return { title, body, locationText, combined };
}

export function addInferredEvidence(
  job: JobOpportunity,
  field: string,
  excerpt: string,
): void {
  const source = job.sources[0];
  if (!source) return;
  const cleaned = cleanText(excerpt).slice(0, 200);
  if (!cleaned) return;
  if (
    !source.evidence.some((e) => e.field === field && e.excerpt === cleaned)
  ) {
    source.evidence.push({ field, excerpt: cleaned, status: "inferred" });
  }
}
