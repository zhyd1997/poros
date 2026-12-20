import type { FieldState } from "@workspace/core";
import type { PorosEmploymentType } from "./http.js";

export type CandidateKind =
  | "job-posting"
  | "recruitment-post"
  | "freelance-opportunity"
  | "paid-open-source"
  | "bounty"
  | "listing-page"
  | "career-landing-page"
  | "unrelated"
  | "uncertain";

export interface CandidateClassification {
  kind: CandidateKind;
  confidence: FieldState;
  accepted: boolean;
  signals: string[];
  inferredEmploymentType?: PorosEmploymentType;
  isAtsPosting: boolean;
  originType:
    | "ats"
    | "career-site"
    | "job-board"
    | "community"
    | "open-source"
    | "web";
}

export interface ClassifyContext {
  readonly url: URL;
  readonly host: string;
  readonly path: string;
  readonly title: string;
  readonly text: string;
  readonly combined: string;
  readonly signals: string[];
}
