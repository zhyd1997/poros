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

export function extractSkills(
  job: JobOpportunity,
  ctx: ExtractionContext,
  options?: ExtractionOptions,
): void {
  if (job.requiredSkills !== null) return;

  const dictionary: readonly SkillDictionaryEntry[] = options?.skillDictionary
    ? options.skillDictionary
    : options?.extraSkills?.length
      ? [...DEFAULT_SKILL_DICTIONARY, ...options.extraSkills]
      : DEFAULT_SKILL_DICTIONARY;

  const splitMatch = PREFERRED_SECTION_SPLIT.exec(ctx.body);
  const primaryText = splitMatch
    ? [ctx.title, ctx.body.slice(0, splitMatch.index)].filter(Boolean).join(" ")
    : ctx.combined;
  const preferredText = splitMatch
    ? ctx.body.slice(splitMatch.index + splitMatch[0].length)
    : "";

  const required: string[] = [];
  for (const { pattern, label } of dictionary) {
    if (pattern.test(primaryText) && !required.includes(label)) {
      required.push(label);
    }
  }
  if (required.length > 0) {
    job.requiredSkills = required;
    setFieldState(job, "requiredSkills", "inferred");
  }

  if (preferredText) {
    const preferred: string[] = [];
    for (const { pattern, label } of dictionary) {
      if (
        pattern.test(preferredText) &&
        !required.includes(label) &&
        !preferred.includes(label)
      ) {
        preferred.push(label);
      }
    }
    if (preferred.length > 0) {
      addInferredEvidence(job, "preferredSkills", preferred.join(", "));
    }
  }
}
