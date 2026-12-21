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

export type DomainBackedScope = Exclude<
  WebSearchScope,
  "career-sites" | "web" | "custom"
>;

export const SCOPE_DOMAINS: Readonly<
  Record<DomainBackedScope, readonly string[]>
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

export const OPEN_WEB_SCOPES = new Set<WebSearchScope>(["web", "career-sites"]);

export function isDomainBackedScope(
  scope: WebSearchScope,
): scope is DomainBackedScope {
  return (
    scope === "ats" ||
    scope === "job-boards" ||
    scope === "community" ||
    scope === "open-source"
  );
}

const KNOWN_ATS_ROOT_HOSTS = [
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
  "boards.eu.greenhouse.io",
  "job-boards.eu.greenhouse.io",
  "jobs.lever.co",
  "jobs.eu.lever.co",
  "jobs.ashbyhq.com",
  "jobs.smartrecruiters.com",
  "apply.workable.com",
];

const GREENHOUSE_HOSTS = new Set([
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
  "boards.eu.greenhouse.io",
  "job-boards.eu.greenhouse.io",
]);
const LEVER_HOSTS = new Set(["jobs.lever.co", "jobs.eu.lever.co"]);

export const JOB_BOARD_HOSTS = new Set([
  "wellfound.com",
  "www.wellfound.com",
  "workatastartup.com",
  "www.workatastartup.com",
  "ycombinator.com",
  "www.ycombinator.com",
  "remoteok.com",
  "www.remoteok.com",
  "weworkremotely.com",
  "www.weworkremotely.com",
  "himalayas.app",
  "www.himalayas.app",
  "remotive.com",
  "www.remotive.com",
]);

export const BOUNTY_HOSTS = new Set([
  "algora.io",
  "console.algora.io",
  "polar.sh",
  "issuehunt.io",
  "gitcoin.co",
]);

export const COMMUNITY_HOSTS = new Set([
  "news.ycombinator.com",
  "reddit.com",
  "www.reddit.com",
  "old.reddit.com",
  "v2ex.com",
  "www.v2ex.com",
  "eleduck.com",
  "www.eleduck.com",
]);

const UUID_PATTERN = "[a-f\\d]{8}-(?:[a-f\\d]{4}-){3}[a-f\\d]{12}";
const LEVER_POSTING_PATH = new RegExp(
  `^/[\\w-]+/${UUID_PATTERN}(?:/apply)?/?$`,
  "i",
);
const ASHBY_POSTING_PATH = new RegExp(
  `^/[\\w-]+/${UUID_PATTERN}(?:/application)?/?$`,
  "i",
);

export type CandidateOriginType =
  | "ats"
  | "career-site"
  | "job-board"
  | "community"
  | "open-source"
  | "web";

function splitDomainPattern(pattern: string): {
  host: string;
  pathPrefix: string;
} {
  const cleaned = pattern
    .toLowerCase()
    .replace(/^\*\./, "")
    .replace(/\/+$/, "");
  const slash = cleaned.indexOf("/");
  if (slash === -1) return { host: cleaned, pathPrefix: "" };
  return {
    host: cleaned.slice(0, slash),
    pathPrefix: cleaned.slice(slash),
  };
}

function hostMatches(hostname: string, targetHost: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === targetHost || lower.endsWith("." + targetHost);
}

export function domainPatternMatchesEntry(
  entry: string,
  rule: string,
): boolean {
  const e = splitDomainPattern(entry);
  const r = splitDomainPattern(rule);
  if (!hostMatches(e.host, r.host)) return false;
  if (!r.pathPrefix) return true;
  return (
    e.pathPrefix === r.pathPrefix || e.pathPrefix.startsWith(r.pathPrefix + "/")
  );
}

export function urlMatchesDomainRule(url: URL, rule: string): boolean {
  const { host, pathPrefix } = splitDomainPattern(rule);
  if (!hostMatches(url.hostname, host)) return false;
  if (!pathPrefix) return true;
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  return pathname === pathPrefix || pathname.startsWith(pathPrefix + "/");
}

/**
 * Guard against spoofed/lookalike ATS domains such as
 * `job-boards.greenhouse.io.example.org` or `jobs.lever.co.evil.test`.
 */
export function isLookalikeAtsHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return KNOWN_ATS_ROOT_HOSTS.some(
    (ats) => lower !== ats && lower.startsWith(ats + "."),
  );
}

const EXACT_ATS_HOSTS = new Set([
  "jobs.ashbyhq.com",
  "jobs.smartrecruiters.com",
  "apply.workable.com",
]);
const ATS_HOST_SUFFIXES = [
  ".myworkdayjobs.com",
  ".recruitee.com",
  ".teamtailor.com",
];

export function isAtsHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    GREENHOUSE_HOSTS.has(lower) ||
    LEVER_HOSTS.has(lower) ||
    EXACT_ATS_HOSTS.has(lower) ||
    ATS_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix))
  );
}

const ATS_PATH_RULES: readonly [
  (host: string) => boolean,
  (url: URL, path: string) => boolean,
][] = [
  [
    (h) => GREENHOUSE_HOSTS.has(h),
    (url, path) =>
      /^\/[\w-]+\/jobs\/\d+$/i.test(path) ||
      Boolean(url.searchParams.get("gh_jid")),
  ],
  [(h) => LEVER_HOSTS.has(h), (_u, path) => LEVER_POSTING_PATH.test(path)],
  [
    (h) => h === "jobs.ashbyhq.com",
    (_u, path) => ASHBY_POSTING_PATH.test(path),
  ],
  [
    (h) => h === "jobs.smartrecruiters.com",
    (_u, path) => /^\/[\w-]+\/[^/]+$/i.test(path),
  ],
  [
    (h) => h.endsWith(".myworkdayjobs.com"),
    (_u, path) => /\/job\/[^/]+/i.test(path),
  ],
  [
    (h) => h === "apply.workable.com",
    (_u, path) => /^\/[\w-]+\/j\/[a-z0-9]+$/i.test(path),
  ],
  [
    (h) => h.endsWith(".recruitee.com"),
    (_u, path) => /^\/o\/[^/]+$/i.test(path),
  ],
  [
    (h) => h.endsWith(".teamtailor.com"),
    (_u, path) => /^\/jobs\/[^/]+$/i.test(path),
  ],
];

export function isIndividualAtsPostingUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const rule = ATS_PATH_RULES.find(([matches]) => matches(host));
  return rule ? rule[1](url, path) : false;
}

export function isCareerHost(host: string): boolean {
  return /^(?:careers|jobs|apply|talent|hiring)\./i.test(host);
}

export function originTypeForHost(host: string): CandidateOriginType {
  if (isAtsHost(host)) return "ats";
  if (
    BOUNTY_HOSTS.has(host) ||
    host === "github.com" ||
    host === "www.github.com"
  ) {
    return "open-source";
  }
  if (COMMUNITY_HOSTS.has(host)) return "community";
  if (JOB_BOARD_HOSTS.has(host)) return "job-board";
  if (isCareerHost(host)) return "career-site";
  return "web";
}
