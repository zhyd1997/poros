import { z } from "zod";

export const webSearchScopeSchema = z.enum([
  "ats",
  "career-sites",
  "job-boards",
  "community",
  "open-source",
  "web",
  "custom",
]);
export type WebSearchScope = z.infer<typeof webSearchScopeSchema>;

export const webSearchScopeStrategySchema = z.enum(["combined", "per-scope"]);
export type WebSearchScopeStrategy = z.infer<
  typeof webSearchScopeStrategySchema
>;

export const DEFAULT_WEB_SEARCH_SCOPES: readonly WebSearchScope[] = [
  "ats",
  "career-sites",
  "job-boards",
];

export const domainPatternSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:\/[a-z0-9._~/-]*)?$/,
    "Invalid domain pattern",
  );

export const SCOPE_DOMAINS: Readonly<
  Record<
    Exclude<WebSearchScope, "career-sites" | "web" | "custom">,
    readonly string[]
  >
> = {
  ats: [
    "boards.greenhouse.io",
    "job-boards.greenhouse.io",
    "boards.eu.greenhouse.io",
    "job-boards.eu.greenhouse.io",
    "jobs.lever.co",
    "jobs.eu.lever.co",
    "jobs.ashbyhq.com",
    "myworkdayjobs.com",
    "apply.workable.com",
    "jobs.smartrecruiters.com",
    "recruitee.com",
    "teamtailor.com",
  ],
  "job-boards": [
    "wellfound.com",
    "workatastartup.com",
    "ycombinator.com/companies",
    "remoteok.com",
    "weworkremotely.com",
    "himalayas.app",
    "remotive.com",
  ],
  community: ["news.ycombinator.com", "reddit.com", "v2ex.com", "eleduck.com"],
  "open-source": [
    "github.com",
    "algora.io",
    "polar.sh",
    "issuehunt.io",
    "gitcoin.co",
  ],
};

export interface DiscoveryPlan {
  scopes: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains: string[];
  explicitIncludeDomains: boolean;
  includeUncertainCandidates: boolean;
  scopeStrategy?: WebSearchScopeStrategy;
  requestedScope?: WebSearchScope;
}
