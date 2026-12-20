import type { FieldState, JobOpportunity } from "@workspace/core";
import { enrichOpportunityFromText } from "../extract.js";
import {
  applyDescriptionContent,
  opportunity,
  setFieldState,
} from "../http.js";
import type { CandidateClassification } from "./classify.js";
import type { WebSearchScope } from "./domains.js";
import { COMPENSATION_EVIDENCE, FUNCTIONAL_JOB_ID_PARAMS } from "./signals.js";

/**
 * Derive a deterministic provider-scoped posting identity from a validated URL
 * without mutating the original URL or dropping functional ID parameters.
 */
export function deriveWebPostingId(url: URL): string {
  const base = url.origin + (url.pathname.replace(/\/+$/, "") || "/");
  const idParts: string[] = [];
  for (const key of ["id", ...FUNCTIONAL_JOB_ID_PARAMS]) {
    const val = url.searchParams.get(key);
    if (val) idParts.push(`${key}=${val}`);
  }
  return idParts.length ? `${base}?${idParts.join("&")}` : base;
}

type EvidenceItem = { field: string; excerpt: string; status?: FieldState };

function buildOpportunityEvidence(input: {
  title: string;
  excerpt: string;
  classification: CandidateClassification;
  discoveryScope?: WebSearchScope;
  extraEvidence?: EvidenceItem[];
}): EvidenceItem[] {
  const { classification, discoveryScope } = input;
  const evidence: EvidenceItem[] = [
    ...(input.extraEvidence ?? []),
    ...(discoveryScope
      ? [
          {
            field: "discovery_scope",
            excerpt: discoveryScope,
            status: "confirmed" as const,
          },
          {
            field: "origin_type",
            excerpt: classification.originType,
            status: classification.confidence,
          },
        ]
      : []),
    {
      field: "candidate_kind",
      excerpt: classification.kind,
      status: classification.confidence,
    },
  ];
  if (classification.signals.length > 0) {
    evidence.push({
      field: "classification_signals",
      excerpt: classification.signals.join(", "),
      status: classification.confidence,
    });
  }
  if (
    classification.kind === "bounty" ||
    classification.kind === "paid-open-source"
  ) {
    const compMatch = COMPENSATION_EVIDENCE.exec(
      [input.title, input.excerpt].filter(Boolean).join(" "),
    );
    if (compMatch) {
      evidence.push({
        field: "compensation_evidence",
        excerpt: compMatch[0],
        status: classification.confidence,
      });
    }
  }
  return evidence;
}

/**
 * Normalize a classified web candidate into a Poros JobOpportunity and run
 * conservative text-based extraction.
 */
export function buildWebOpportunity(input: {
  provider: string;
  url: URL;
  title: string;
  excerpt: string;
  retrievedAt: string;
  classification: CandidateClassification;
  discoveryScope?: WebSearchScope;
  extraEvidence?: EvidenceItem[];
}): JobOpportunity {
  const { classification, url } = input;
  const job = opportunity(input.title, {
    provider: input.provider,
    postingId: deriveWebPostingId(url),
    url: url.href,
    retrievedAt: input.retrievedAt,
    evidence: buildOpportunityEvidence(input),
  });
  setFieldState(job, "candidateClassification", classification.confidence);
  if (
    classification.isAtsPosting ||
    classification.originType === "job-board" ||
    classification.originType === "career-site"
  ) {
    job.applicationUrl = url.href;
  }
  applyDescriptionContent(job, input.excerpt);
  if (classification.inferredEmploymentType && job.employmentTypes === null) {
    job.employmentTypes = [classification.inferredEmploymentType];
    setFieldState(job, "employmentTypes", "inferred");
    job.sources[0]!.evidence.push({
      field: "employmentTypes",
      excerpt: classification.signals.join(", ") || classification.kind,
      status: "inferred",
    });
  }
  enrichOpportunityFromText(job, { title: job.title, text: input.excerpt });
  return job;
}
