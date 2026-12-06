import type { JobOpportunity } from "@workspace/core";
import { setFieldState, type PorosEmploymentType } from "../http.js";
import { addInferredEvidence, type ExtractionContext } from "./shared.js";

// Only explicit compensation-backed open-source terms establish paid-open-source;
// ordinary mentions like "contribute to open-source projects" must NOT match.
const EMPLOYMENT_PATTERNS: readonly [RegExp, PorosEmploymentType][] = [
  [
    /\b(?:paid\s+open[- ]?source|open[- ]?source\s+(?:bounty|bounties|grant|grants|fellowship|stipend))\b|(?:开源悬赏|开源赏金|付费开源)/i,
    "paid-open-source",
  ],
  [/\bcontract[- ]to[- ]hire\b/i, "contract-to-hire"],
  [/\b(?:freelance|freelancer)\b|(?:自由职业|外包项目|兼职外包)/i, "freelance"],
  [/\bpart[- ]time\b|兼职/i, "part-time"],
  [
    /\b(?:contract\s+(?:role|position|opportunity|engineer|developer)|independent\s+contractor|1099\s+contract)\b|(?:合同制|顾问外包)/i,
    "contract",
  ],
  [/\bfull[- ]time\b|全职/i, "full-time"],
];

export function extractEmploymentTypes(
  job: JobOpportunity,
  ctx: ExtractionContext,
): void {
  if (job.employmentTypes !== null) return;
  const types: PorosEmploymentType[] = [];
  const snippets: string[] = [];
  for (const [pattern, value] of EMPLOYMENT_PATTERNS) {
    const match = pattern.exec(ctx.combined);
    if (match && !types.includes(value)) {
      types.push(value);
      snippets.push(match[0]);
    }
  }
  if (types.length > 0) {
    job.employmentTypes = types;
    setFieldState(job, "employmentTypes", "inferred");
    addInferredEvidence(job, "employmentTypes", snippets.join("; "));
  }
}
