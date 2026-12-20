import type { JobOpportunity } from "@workspace/core";
import { setFieldState } from "../http.js";
import {
  addInferredEvidence,
  type ExtractionContext,
  type ExtractionOptions,
  type SkillDictionaryEntry,
} from "./shared.js";

export const DEFAULT_SKILL_DICTIONARY: readonly SkillDictionaryEntry[] = [
  { pattern: /\bTypeScript\b/i, label: "TypeScript" },
  { pattern: /\bJavaScript\b/i, label: "JavaScript" },
  { pattern: /\bReact(?:\.js)?\b/i, label: "React" },
  { pattern: /\bNext\.?js\b/i, label: "Next.js" },
  { pattern: /\bVue(?:\.js)?\b/i, label: "Vue" },
  { pattern: /\bAngular\b/i, label: "Angular" },
  { pattern: /\bSvelte\b/i, label: "Svelte" },
  { pattern: /\bNode\.?js\b/i, label: "Node.js" },
  { pattern: /\bPython\b/i, label: "Python" },
  {
    pattern:
      /\bGolang\b|(?:\bGo\b(?=\s*(?:\/|,|\band\b|developer|engineer|programming|backend|services|microservices|language)))/i,
    label: "Go",
  },
  { pattern: /\bRust\b/i, label: "Rust" },
  { pattern: /\bJava\b(?!Script)/i, label: "Java" },
  { pattern: /\bKotlin\b/i, label: "Kotlin" },
  { pattern: /\bSwift\b/i, label: "Swift" },
  { pattern: /(?:^|[\s,/(])C\+\+(?=$|[\s,.;/)])/i, label: "C++" },
  { pattern: /(?:^|[\s,/(])C#(?=$|[\s,.;/)])/i, label: "C#" },
  { pattern: /\bPostgreSQL\b|\bPostgres\b/i, label: "PostgreSQL" },
  { pattern: /\bGraphQL\b/i, label: "GraphQL" },
  { pattern: /\bSQL\b/i, label: "SQL" },
  { pattern: /\bDocker\b/i, label: "Docker" },
  { pattern: /\bKubernetes\b|\bK8s\b/i, label: "Kubernetes" },
  { pattern: /\bTerraform\b/i, label: "Terraform" },
  { pattern: /\bAWS\b/, label: "AWS" },
  { pattern: /\bGCP\b|Google\s+Cloud/i, label: "GCP" },
  { pattern: /\bAzure\b/i, label: "Azure" },
  { pattern: /\bTailwind(?:\s+CSS)?\b/i, label: "Tailwind CSS" },
];

// Split off "Nice to have" / "Preferred qualifications" / "加分项" sections so
// optional bonus skills are recorded as preferred evidence rather than conflated
// with required skills.
const PREFERRED_SECTION_SPLIT =
  /\b(?:nice\s+to\s+have|preferred\s+(?:qualifications?|skills?|experience)|bonus\s+(?:points?|skills?|qualifications?)|optional\s+skills?)\s*[:\-–]?|加分项\s*[：:]?/i;

function resolveSkillDictionary(
  options?: ExtractionOptions,
): readonly SkillDictionaryEntry[] {
  if (options?.skillDictionary) return options.skillDictionary;
  if (options?.extraSkills?.length) {
    return [...DEFAULT_SKILL_DICTIONARY, ...options.extraSkills];
  }
  return DEFAULT_SKILL_DICTIONARY;
}

function matchSkillLabels(
  text: string,
  dictionary: readonly SkillDictionaryEntry[],
  excluded: readonly string[] = [],
): string[] {
  const matched: string[] = [];
  for (const { pattern, label } of dictionary) {
    if (
      pattern.test(text) &&
      !excluded.includes(label) &&
      !matched.includes(label)
    ) {
      matched.push(label);
    }
  }
  return matched;
}

export function extractSkills(
  job: JobOpportunity,
  ctx: ExtractionContext,
  options?: ExtractionOptions,
): void {
  if (job.requiredSkills !== null) return;
  const dictionary = resolveSkillDictionary(options);
  const splitMatch = PREFERRED_SECTION_SPLIT.exec(ctx.body);
  const primaryText = splitMatch
    ? [ctx.title, ctx.body.slice(0, splitMatch.index)].filter(Boolean).join(" ")
    : ctx.combined;
  const required = matchSkillLabels(primaryText, dictionary);
  if (required.length > 0) {
    job.requiredSkills = required;
    setFieldState(job, "requiredSkills", "inferred");
  }
  if (!splitMatch) return;
  const preferredText = ctx.body.slice(splitMatch.index + splitMatch[0].length);
  const preferred = matchSkillLabels(preferredText, dictionary, required);
  if (preferred.length > 0) {
    addInferredEvidence(job, "preferredSkills", preferred.join(", "));
  }
}
