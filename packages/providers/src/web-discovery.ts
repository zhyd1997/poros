import type {
  FieldState,
  JobOpportunity,
  ProviderExecutionPlan,
  ProviderExecutionUnit,
  SearchQuery,
} from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  applyDescriptionContent,
  cleanText,
  opportunity,
  setFieldState,
  type PorosEmploymentType,
} from "./http.js";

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

const OPEN_WEB_SCOPES = new Set<WebSearchScope>(["web", "career-sites"]);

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
const JOB_BOARD_HOSTS = new Set([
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
const BOUNTY_HOSTS = new Set([
  "algora.io",
  "console.algora.io",
  "polar.sh",
  "issuehunt.io",
  "gitcoin.co",
]);
const COMMUNITY_HOSTS = new Set([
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

export interface DiscoveryPlan {
  scopes: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains: string[];
  explicitIncludeDomains: boolean;
  includeUncertainCandidates: boolean;
  scopeStrategy?: WebSearchScopeStrategy;
  requestedScope?: WebSearchScope;
}

/**
 * Resolve search scopes and domain allowlist/blocklist with deterministic precedence:
 * 1. Explicit `excludeDomains` always removes matching entries from `includeDomains`
 *    and is enforced locally on returned results.
 * 2. Explicit `includeDomains` overrides scope-derived domains (required when `"custom"`
 *    is selected).
 * 3. If no explicit `includeDomains` is given and any open-web scope (`"web"` or
 *    `"career-sites"`) is active, upstream search runs without a hard `includeDomains`
 *    allowlist so general web and career-site discovery are not restricted to ATS domains.
 * 4. Otherwise, curated domains for the selected domain-backed scopes are unioned in a
 *    single bounded list (no multi-request amplification).
 */
export function resolveDiscoveryPlan(input: {
  scopes?: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains?: string[];
  includeUncertainCandidates?: boolean;
}): DiscoveryPlan {
  const scopes: WebSearchScope[] =
    input.scopes && input.scopes.length > 0
      ? [...new Set(input.scopes)]
      : input.includeDomains && input.includeDomains.length > 0
        ? ["custom"]
        : [...DEFAULT_WEB_SEARCH_SCOPES];

  const excludeDomains = [
    ...new Set((input.excludeDomains ?? []).map((d) => d.toLowerCase())),
  ];

  const explicitInclude = input.includeDomains
    ? [...new Set(input.includeDomains.map((d) => d.toLowerCase()))]
    : undefined;

  if (
    scopes.includes("custom") &&
    (!explicitInclude || explicitInclude.length === 0)
  ) {
    throw new TypeError("Scope 'custom' requires non-empty includeDomains");
  }

  let effectiveInclude: string[] | undefined;
  if (explicitInclude && explicitInclude.length > 0) {
    effectiveInclude = explicitInclude.filter(
      (entry) =>
        !excludeDomains.some((ex) => domainPatternMatchesEntry(entry, ex)),
    );
    if (effectiveInclude.length === 0) {
      throw new TypeError(
        "All includeDomains entries were excluded by excludeDomains",
      );
    }
  } else if (!scopes.some((s) => OPEN_WEB_SCOPES.has(s))) {
    const union: string[] = [];
    for (const scope of scopes) {
      if (
        scope === "ats" ||
        scope === "job-boards" ||
        scope === "community" ||
        scope === "open-source"
      ) {
        for (const domain of SCOPE_DOMAINS[scope]) {
          if (
            !union.includes(domain) &&
            !excludeDomains.some((ex) => domainPatternMatchesEntry(domain, ex))
          ) {
            union.push(domain);
          }
        }
      }
    }
    if (union.length > 0) effectiveInclude = union;
  }

  return {
    scopes,
    ...(effectiveInclude ? { includeDomains: effectiveInclude } : {}),
    excludeDomains,
    explicitIncludeDomains: Boolean(
      explicitInclude && explicitInclude.length > 0,
    ),
    includeUncertainCandidates: input.includeUncertainCandidates ?? false,
    scopeStrategy: "combined",
  };
}

/**
 * Resolve independent discovery plans for `scopeStrategy: "per-scope"`.
 * Domain precedence:
 * 1. Explicit `excludeDomains` always removes matching entries from every unit and is
 *    enforced both upstream and locally.
 * 2. Explicit `includeDomains` is never bypassed: when set, every scope unit stays
 *    within the filtered explicit allowlist (and equivalent units are deduplicated).
 * 3. Without explicit `includeDomains`:
 *    - `ats`, `job-boards`, `community`, `open-source` each use their own curated
 *      domain list minus `excludeDomains`. If all curated domains of a scope are
 *      excluded, that scope is omitted rather than widened to the open web.
 *    - `career-sites` and `web` run without a curated domain allowlist so career pages
 *      and open web sources never silently inherit an ATS-only restriction.
 */
export function resolvePerScopeDiscoveryPlans(input: {
  scopes?: WebSearchScope[];
  includeDomains?: string[];
  excludeDomains?: string[];
  includeUncertainCandidates?: boolean;
}): {
  configuredScopes: WebSearchScope[];
  scopePlans: Map<WebSearchScope, DiscoveryPlan>;
} {
  const combined = resolveDiscoveryPlan(input);
  const configuredScopes = combined.scopes;
  const excludeDomains = combined.excludeDomains;
  const explicitInclude = combined.explicitIncludeDomains
    ? combined.includeDomains
    : undefined;
  const scopePlans = new Map<WebSearchScope, DiscoveryPlan>();

  for (const scope of configuredScopes) {
    let effectiveInclude: string[] | undefined;
    if (explicitInclude && explicitInclude.length > 0) {
      effectiveInclude = [...explicitInclude];
    } else if (
      scope === "ats" ||
      scope === "job-boards" ||
      scope === "community" ||
      scope === "open-source"
    ) {
      const filtered = SCOPE_DOMAINS[scope].filter(
        (domain) =>
          !excludeDomains.some((ex) => domainPatternMatchesEntry(domain, ex)),
      );
      if (filtered.length === 0) {
        // Never silently widen a domain-backed scope whose curated domains were all excluded.
        continue;
      }
      effectiveInclude = filtered;
    }

    scopePlans.set(scope, {
      scopes: [scope],
      ...(effectiveInclude ? { includeDomains: effectiveInclude } : {}),
      excludeDomains: [...excludeDomains],
      explicitIncludeDomains: combined.explicitIncludeDomains,
      includeUncertainCandidates: combined.includeUncertainCandidates,
      scopeStrategy: "per-scope",
      requestedScope: scope,
    });
  }

  if (scopePlans.size === 0) {
    throw new TypeError(
      "All domains for selected scopes were excluded by excludeDomains",
    );
  }

  return { configuredScopes, scopePlans };
}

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

function domainPatternMatchesEntry(entry: string, rule: string): boolean {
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

export function isUrlAllowedByPlan(url: URL, plan: DiscoveryPlan): boolean {
  if (isLookalikeAtsHost(url.hostname)) return false;
  if (plan.excludeDomains.some((rule) => urlMatchesDomainRule(url, rule)))
    return false;
  if (plan.includeDomains && plan.includeDomains.length > 0) {
    return plan.includeDomains.some((rule) => urlMatchesDomainRule(url, rule));
  }
  return true;
}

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

function isAtsHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    GREENHOUSE_HOSTS.has(lower) ||
    LEVER_HOSTS.has(lower) ||
    lower === "jobs.ashbyhq.com" ||
    lower === "jobs.smartrecruiters.com" ||
    lower === "apply.workable.com" ||
    lower.endsWith(".myworkdayjobs.com") ||
    lower.endsWith(".recruitee.com") ||
    lower.endsWith(".teamtailor.com")
  );
}

function isIndividualAtsPostingUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (GREENHOUSE_HOSTS.has(host)) {
    return (
      /^\/[\w-]+\/jobs\/\d+$/i.test(path) ||
      Boolean(url.searchParams.get("gh_jid"))
    );
  }
  if (LEVER_HOSTS.has(host)) return LEVER_POSTING_PATH.test(path);
  if (host === "jobs.ashbyhq.com") return ASHBY_POSTING_PATH.test(path);
  if (host === "jobs.smartrecruiters.com")
    return /^\/[\w-]+\/[^/]+$/i.test(path);
  if (host.endsWith(".myworkdayjobs.com")) return /\/job\/[^/]+/i.test(path);
  if (host === "apply.workable.com")
    return /^\/[\w-]+\/j\/[a-z0-9]+$/i.test(path);
  if (host.endsWith(".recruitee.com")) return /^\/o\/[^/]+$/i.test(path);
  if (host.endsWith(".teamtailor.com")) return /^\/jobs\/[^/]+$/i.test(path);
  return false;
}

const COMPENSATION_EVIDENCE =
  /(?:(?:\$|€|£|¥|USD|EUR|GBP|USDC|USDT|ETH|RMB|CNY)\s*\d[\d,]*(?:\.\d+)?\s*k?|\d[\d,]*(?:\.\d+)?\s*(?:USD|EUR|GBP|USDC|USDT|元|人民币|k\/月|k-?\d+k)|\/bounty\s+\$?\d+)/i;
const BOUNTY_KEYWORDS =
  /\b(?:bounty|bounties|reward|algora|issuehunt|polar\.sh|gitcoin)\b|(?:悬赏|赏金)/i;
const PAID_OSS_KEYWORDS =
  /\b(?:paid\s+open[- ]?source|open[- ]?source\s+(?:grant|grants|fellowship|stipend)|funded\s+(?:open[- ]?source|contributor)|paid\s+contributor|stipend|grant\s+program)\b|(?:付费开源|开源资助|开源奖学金)/i;
const EXPLICIT_UNPAID_SIGNAL =
  /\b(?:unpaid\s+(?:issue|task|role|work|internship|opportunity)|no\s+(?:bounty|reward|compensation|pay)|not\s+(?:a\s+)?paid|without\s+(?:pay|compensation)|volunteer[- ]only)\b|(?:无报酬|无偿|无赏金|不提供报酬)/i;
const BOUNTY_DISCUSSION_SIGNAL =
  /\b(?:bounty\s+(?:program|policy|guidelines|discussion|ideas?)|how\s+bounties\s+work|should\s+we\s+(?:add|offer|introduce|start)\b[^.?!]{0,40}\bbount(?:y|ies)|^rfc:)/i;
const EXPLICIT_INACTIVE_SIGNAL =
  /(?:\b(?:this\s+(?:job|role|position|opening|posting|opportunity|listing|bounty|task)\s+(?:is\s+(?:now\s+)?(?:closed|filled|expired|archived|cancelled|canceled|completed|inactive)|has\s+(?:been\s+)?(?:closed|filled|expired|cancelled|canceled|completed|removed)|is\s+no\s+longer\s+(?:available|open|active|accepting\s+applications))|(?:position|role|job|opening|vacancy)\s+(?:is\s+|has\s+been\s+)?(?:closed|filled|expired)|no\s+longer\s+accepting\s+(?:applications|candidates|submissions)|applications?\s+(?:are|is)\s+(?:now\s+)?closed|posting\s+(?:has\s+)?expired|bounty\s+(?:has\s+been\s+)?(?:claimed|awarded|completed|closed|cancelled|canceled)|(?:cancelled|canceled)\s+bounty)\b|\[(?:closed|filled|expired|solved|completed|已关闭|已招满|已结束|已失效)\]|【(?:已关闭|已招满|已结束|已失效)】|该(?:职位|岗位|招聘|悬赏|任务)?已(?:关闭|招满|下线|失效|过期|结束|停止招聘|取消|完成)|(?:职位|岗位|招聘)已(?:关闭|招满|下线|停止|过期|结束)|已停止招聘|停止接收简历|停止投递)/i;
const AGGREGATE_RECRUITMENT_TITLE =
  /(?:\b(?:ask\s+hn:\s*)?who(?:'s|’s|\s+is)\s+hiring\b|\b(?:monthly|weekly|quarterly)?\s*(?:hiring|job|jobs|who(?:'s|’s|\s+is)\s+hiring)\s+(?:mega)?thread\b|\b(?:open|all|active|explore)\s+bounties\b|\bbounty\s+directory\b|(?:招聘汇总|招聘合集|内推汇总|岗位汇总|悬赏列表))/i;
const COMPANY_WIDE_HIRING_ANNOUNCEMENT =
  /\b(?:hiring\s+across\s+(?:multiple|all|engineering|product|design|several|our)\b|multiple\s+(?:open\s+)?(?:roles|positions)|all\s+open\s+(?:engineering|product|design)?\s*(?:roles|positions)|hiring\s+for\s+multiple\s+roles)\b|(?:多个岗位|全线扩招|社招校招多个岗位)/i;
const HIRING_SIGNAL_EN =
  /(?:\[hiring\]|\b(?:we(?:'re|’re|\s+are)\s+hiring|is\s+hiring|now\s+hiring|hiring\s+(?:a|an|for|remote|full[- ]?time|senior|staff|lead|frontend|backend|fullstack|engineer|developer|designer)|looking\s+for\s+(?:a|an)\s+(?:freelance|contract|remote|senior|staff|lead|frontend|backend|full[- ]?stack|software|react|next\.?js|typescript)?\s*(?:engineer|developer|contractor|designer)|need\s+(?:a|an)\s+(?:freelance|contract|remote)?\s*(?:engineer|developer|contractor|designer)|apply\s+now|job\s+description|open\s+position)\b)/i;
const HIRING_SIGNAL_ZH =
  /(?:招聘|诚聘|急招|内推|招人|求贤|岗位职责|任职要求|投递简历|寻找.*(?:工程师|开发|外包|设计师))/;
const FREELANCE_SIGNAL =
  /\b(?:freelance|freelancer|contractor|contract\s+(?:work|gig|project|role)|gig|hourly\s+rate|fixed[- ]price)\b|(?:外包|兼职项目|自由职业|按小时计费)/i;
const ROLE_TITLE_SIGNAL =
  /\b(?:engineer|developer|architect|designer|product\s+manager|scientist|analyst|sre|devops|programmer|researcher|cto|vp\s+engineering|tech\s+lead|frontend|backend|full[- ]?stack|mobile|ios|android|ml|ai)\b|(?:工程师|开发|架构师|设计师|产品经理|前端|后端|全栈|算法)/i;
const JOB_SEEKER_OR_SELF_PROMO_SIGNAL =
  /(?:\[for\s+hire\]|\b(?:looking\s+for\s+(?:a\s+job|my\s+next\s+(?:role|job|position|opportunity)|freelance\s+work|contract\s+work|work\b|roles\b)|available\s+for\s+(?:hire|freelance|contract\s+work|projects)|hire\s+me\b|open\s+to\s+work\b|seeking\s+(?:a\s+)?(?:new\s+)?(?:role|position|job|opportunities)|freelance\s+(?:services|availability)|offering\s+(?:custom\s+)?(?:freelance|web|software|full[- ]?stack)?\s*development\s+services|\bmy\s+portfolio\b)\b|(?:求职|找工作|自荐|个人接单|可接单|承接(?:各类|远程)?(?:外包|项目|开发)|提供[^\n。]{0,20}(?:外包)?开发服务|期望薪资))/i;
const PORTFOLIO_TITLE_SIGNAL = /\bportfolio\b|\bfreelance\s+services\b/i;
const CAREER_LANDING_TITLE =
  /^(?:careers?(?:\s+(?:at|@|-|\|).*)?|jobs?(?:\s+(?:at|@|-|\|).*)?|all\s+(?:open\s+)?(?:jobs|roles|positions)|open\s+(?:roles|positions)|join\s+(?:our\s+)?team|work\s+(?:with|at)\s+us|hiring(?:\s+at\s+.*)?)$/i;
const LISTING_AGGREGATION_TITLE =
  /^(?:top\s+\d+.*\bjobs\b|\d[\d,]*\+?\s+.*\bjobs\b|remote\s+.*\bjobs\b|search\s+jobs|browse\s+jobs|find\s+.*\bjobs\b|latest\s+.*\bjobs\b|job\s+board|(?:engineering|software|frontend|backend|developer|design|product)\s+jobs\b)/i;
const CATEGORY_JOB_PATH_SEGMENT =
  /^\/(?:jobs?|careers?|roles?|openings?|remote-jobs)\/(?:engineering|design|product|marketing|sales|operations|finance|legal|remote|all|search|list|categories?|tags?|remote-[a-z0-9-]+-jobs)$/i;
const BOUNTY_DIRECTORY_PATH =
  /^\/(?:$|bounties|explore|leaderboard|orgs?|[^/]+\/bounties)$/i;
const UNRELATED_ARTICLE_TITLE =
  /\b(?:job\s+search\s+tips|how\s+to\s+(?:get\s+hired|prepare\s+for\s+interviews|write\s+a\s+resume)|interview\s+questions|salary\s+guide|career\s+advice|resume\s+template)\b/i;
const FUNCTIONAL_JOB_ID_PARAMS = [
  "gh_jid",
  "jobId",
  "job_id",
  "jk",
  "ashby_jid",
  "req",
  "requisitionId",
  "vacancyId",
  "postingId",
];

function originTypeForHost(
  host: string,
): CandidateClassification["originType"] {
  if (isAtsHost(host)) return "ats";
  if (
    BOUNTY_HOSTS.has(host) ||
    host === "github.com" ||
    host === "www.github.com"
  )
    return "open-source";
  if (COMMUNITY_HOSTS.has(host)) return "community";
  if (JOB_BOARD_HOSTS.has(host)) return "job-board";
  if (/^(?:careers|jobs|apply|talent|hiring)\./i.test(host))
    return "career-site";
  return "web";
}

function isJobSeekerOrSelfPromo(title: string, combined: string): boolean {
  if (/\[hiring\]/i.test(title)) return false;
  return (
    JOB_SEEKER_OR_SELF_PROMO_SIGNAL.test(combined) ||
    PORTFOLIO_TITLE_SIGNAL.test(title)
  );
}

/**
 * Deterministically classify a discovered web search result without an LLM.
 */
export function classifyCandidate(input: {
  url: URL;
  title: string;
  text?: string | null;
}): CandidateClassification {
  const { url } = input;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const title = cleanText(input.title);
  const text = cleanText(input.text ?? "");
  const combined = [title, text].filter(Boolean).join(" ");
  const signals: string[] = [];

  // 0. Reject spoofed/lookalike ATS domains immediately.
  if (isLookalikeAtsHost(host)) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["lookalike-ats-host"],
      isAtsPosting: false,
      originType: "web",
    };
  }

  // 0.5. Reject explicitly inactive/closed/filled/expired postings (including ATS URLs).
  if (EXPLICIT_INACTIVE_SIGNAL.test(combined)) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["explicitly-inactive-opportunity"],
      isAtsPosting: false,
      originType: originTypeForHost(host),
    };
  }

  // 1. Recognized ATS hosts.
  if (isAtsHost(host)) {
    if (isIndividualAtsPostingUrl(url)) {
      signals.push("recognized-ats-posting-url");
      return {
        kind: "job-posting",
        confidence: "confirmed",
        accepted: true,
        signals,
        isAtsPosting: true,
        originType: "ats",
      };
    }
    return {
      kind: "career-landing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["ats-board-root-or-listing"],
      isAtsPosting: false,
      originType: "ats",
    };
  }

  // 2. Dedicated bounty platforms.
  if (BOUNTY_HOSTS.has(host)) {
    if (
      BOUNTY_DIRECTORY_PATH.test(path) ||
      AGGREGATE_RECRUITMENT_TITLE.test(title) ||
      LISTING_AGGREGATION_TITLE.test(title)
    ) {
      return {
        kind: "listing-page",
        confidence: "confirmed",
        accepted: false,
        signals: ["bounty-directory-or-listing"],
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    if (
      EXPLICIT_UNPAID_SIGNAL.test(combined) ||
      BOUNTY_DISCUSSION_SIGNAL.test(combined)
    ) {
      return {
        kind: "unrelated",
        confidence: "confirmed",
        accepted: false,
        signals: ["bounty-unpaid-or-discussion"],
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    const isDetailPath =
      path !== "/" && path.split("/").filter(Boolean).length >= 2;
    if (isDetailPath && COMPENSATION_EVIDENCE.test(combined)) {
      signals.push("bounty-platform-posting-with-compensation");
      return {
        kind: "bounty",
        confidence: "inferred",
        accepted: true,
        signals,
        inferredEmploymentType: "paid-open-source",
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    return {
      kind: isDetailPath ? "uncertain" : "listing-page",
      confidence: isDetailPath ? "unknown" : "confirmed",
      accepted: false,
      signals: [
        isDetailPath
          ? "bounty-uncertain-compensation"
          : "bounty-directory-or-listing",
      ],
      isAtsPosting: false,
      originType: "open-source",
    };
  }

  // 3. GitHub Issues and Discussions — NEVER treat ordinary issues as paid opportunities
  // without explicit compensation/grant/bounty evidence.
  if (host === "github.com" || host === "www.github.com") {
    const isIssueOrDiscussion =
      /^\/[\w.-]+\/[\w.-]+\/(?:issues|discussions)\/\d+$/i.test(path);
    if (!isIssueOrDiscussion) {
      return {
        kind: "unrelated",
        confidence: "confirmed",
        accepted: false,
        signals: ["github-non-issue-page"],
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    if (
      EXPLICIT_UNPAID_SIGNAL.test(combined) ||
      BOUNTY_DISCUSSION_SIGNAL.test(combined) ||
      AGGREGATE_RECRUITMENT_TITLE.test(title)
    ) {
      return {
        kind: "unrelated",
        confidence: "confirmed",
        accepted: false,
        signals: ["github-unpaid-or-bounty-discussion"],
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    const hasComp = COMPENSATION_EVIDENCE.test(combined);
    const hasBounty = BOUNTY_KEYWORDS.test(combined);
    const hasPaidOss = PAID_OSS_KEYWORDS.test(combined);
    if (hasBounty && hasComp) {
      signals.push("github-bounty-with-compensation");
      return {
        kind: "bounty",
        confidence: "inferred",
        accepted: true,
        signals,
        inferredEmploymentType: "paid-open-source",
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    if (hasPaidOss && hasComp) {
      signals.push("github-paid-open-source-with-compensation");
      return {
        kind: "paid-open-source",
        confidence: "inferred",
        accepted: true,
        signals,
        inferredEmploymentType: "paid-open-source",
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    if (hasBounty || hasPaidOss) {
      return {
        kind: "uncertain",
        confidence: "unknown",
        accepted: false,
        signals: ["bounty-uncertain-compensation"],
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    if (
      !isJobSeekerOrSelfPromo(title, combined) &&
      (HIRING_SIGNAL_EN.test(combined) || HIRING_SIGNAL_ZH.test(combined)) &&
      ROLE_TITLE_SIGNAL.test(combined) &&
      hasComp
    ) {
      signals.push("github-hiring-discussion");
      return {
        kind: "recruitment-post",
        confidence: "inferred",
        accepted: true,
        signals,
        isAtsPosting: false,
        originType: "community",
      };
    }
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["github-issue-without-compensation-evidence"],
      isAtsPosting: false,
      originType: "open-source",
    };
  }

  // 4. Community recruitment platforms (Hacker News, Reddit, V2EX, Eleduck).
  if (COMMUNITY_HOSTS.has(host)) {
    if (AGGREGATE_RECRUITMENT_TITLE.test(title)) {
      return {
        kind: "listing-page",
        confidence: "confirmed",
        accepted: false,
        signals: ["community-aggregate-recruitment-thread"],
        isAtsPosting: false,
        originType: "community",
      };
    }
    if (isJobSeekerOrSelfPromo(title, combined)) {
      return {
        kind: "unrelated",
        confidence: "confirmed",
        accepted: false,
        signals: ["job-seeker-for-hire-post"],
        isAtsPosting: false,
        originType: "community",
      };
    }
    const isCommunityPost =
      (host === "news.ycombinator.com" &&
        path === "/item" &&
        /^\d+$/.test(url.searchParams.get("id") ?? "")) ||
      (host.endsWith("reddit.com") &&
        /^\/r\/[^/]+\/comments\/[^/]+/i.test(path)) ||
      (host.endsWith("v2ex.com") && /^\/t\/\d+$/i.test(path)) ||
      (host.endsWith("eleduck.com") && /^\/posts\/[^/]+$/i.test(path));

    if (!isCommunityPost) {
      return {
        kind: "listing-page",
        confidence: "confirmed",
        accepted: false,
        signals: ["community-index-page"],
        isAtsPosting: false,
        originType: "community",
      };
    }
    if (COMPANY_WIDE_HIRING_ANNOUNCEMENT.test(combined)) {
      return {
        kind: "listing-page",
        confidence: "inferred",
        accepted: false,
        signals: ["company-wide-hiring-announcement"],
        isAtsPosting: false,
        originType: "community",
      };
    }
    const hasHiring =
      HIRING_SIGNAL_EN.test(combined) || HIRING_SIGNAL_ZH.test(combined);
    const hasRole = ROLE_TITLE_SIGNAL.test(combined);
    const hasFreelance = FREELANCE_SIGNAL.test(combined);
    const hasBounty =
      BOUNTY_KEYWORDS.test(combined) &&
      COMPENSATION_EVIDENCE.test(combined) &&
      !EXPLICIT_UNPAID_SIGNAL.test(combined) &&
      !BOUNTY_DISCUSSION_SIGNAL.test(combined);

    if (hasBounty) {
      signals.push("community-bounty-post");
      return {
        kind: "bounty",
        confidence: "inferred",
        accepted: true,
        signals,
        inferredEmploymentType: "paid-open-source",
        isAtsPosting: false,
        originType: "community",
      };
    }
    if (hasFreelance && hasHiring && hasRole) {
      signals.push("community-freelance-post");
      return {
        kind: "freelance-opportunity",
        confidence: "inferred",
        accepted: true,
        signals,
        inferredEmploymentType: "freelance",
        isAtsPosting: false,
        originType: "community",
      };
    }
    if (hasHiring && hasRole) {
      signals.push("community-recruitment-post");
      return {
        kind: "recruitment-post",
        confidence: "inferred",
        accepted: true,
        signals,
        isAtsPosting: false,
        originType: "community",
      };
    }
    if (hasHiring) {
      return {
        kind: "uncertain",
        confidence: "unknown",
        accepted: false,
        signals: ["community-hiring-without-specific-role"],
        isAtsPosting: false,
        originType: "community",
      };
    }
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["community-non-hiring-discussion"],
      isAtsPosting: false,
      originType: "community",
    };
  }

  // 5. Public job boards & startup hiring platforms.
  if (JOB_BOARD_HOSTS.has(host)) {
    const isCategoryListingPath = CATEGORY_JOB_PATH_SEGMENT.test(path);
    const isIndividualBoardPosting =
      !isCategoryListingPath &&
      ((host.endsWith("wellfound.com") && /^\/jobs\/\d+/i.test(path)) ||
        (host.endsWith("workatastartup.com") && /^\/jobs\/\d+/i.test(path)) ||
        (host.endsWith("ycombinator.com") &&
          /^\/companies\/[^/]+\/jobs\/[^/]+$/i.test(path)) ||
        (host.endsWith("remoteok.com") &&
          /^\/remote-jobs\/[^/]+$/i.test(path) &&
          !/-jobs$/i.test(path)) ||
        (host.endsWith("weworkremotely.com") &&
          /^\/remote-jobs\/[^/]+$/i.test(path)) ||
        (host.endsWith("himalayas.app") &&
          /^\/companies\/[^/]+\/jobs\/[^/]+$/i.test(path)) ||
        (host.endsWith("remotive.com") &&
          /^\/remote-jobs\/[^/]+\/[^/]+$/i.test(path)));

    if (
      isIndividualBoardPosting &&
      !LISTING_AGGREGATION_TITLE.test(title) &&
      !AGGREGATE_RECRUITMENT_TITLE.test(title) &&
      !CAREER_LANDING_TITLE.test(title)
    ) {
      signals.push("job-board-posting-url");
      return {
        kind: "job-posting",
        confidence: "confirmed",
        accepted: true,
        signals,
        isAtsPosting: false,
        originType: "job-board",
      };
    }
    return {
      kind: "listing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["job-board-listing-or-directory"],
      isAtsPosting: false,
      originType: "job-board",
    };
  }

  // 6. General web & independently hosted company career sites.
  if (UNRELATED_ARTICLE_TITLE.test(title)) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["career-advice-or-blog-article"],
      isAtsPosting: false,
      originType: "web",
    };
  }

  if (isJobSeekerOrSelfPromo(title, combined)) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["job-seeker-or-self-promotion"],
      isAtsPosting: false,
      originType: "web",
    };
  }

  const hasJobIdParam = FUNCTIONAL_JOB_ID_PARAMS.some((k) =>
    Boolean(url.searchParams.get(k)),
  );
  const isCareerLandingPath =
    !hasJobIdParam &&
    (path === "/" ||
      /^\/(?:careers?|jobs?|openings?|positions?|vacancies|join(?:-us)?|work-with-us|hiring|team|about)$/i.test(
        path,
      ));
  const isListingPath =
    !hasJobIdParam &&
    (/^\/(?:search|list|all|categories?|tags?|remote-[a-z-]+-jobs|bounties)$/i.test(
      path,
    ) ||
      CATEGORY_JOB_PATH_SEGMENT.test(path));

  if (
    AGGREGATE_RECRUITMENT_TITLE.test(title) ||
    LISTING_AGGREGATION_TITLE.test(title) ||
    isListingPath
  ) {
    return {
      kind: "listing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["job-listing-or-aggregation-page"],
      isAtsPosting: false,
      originType: "web",
    };
  }

  if (
    CAREER_LANDING_TITLE.test(title) ||
    (isCareerLandingPath &&
      !HIRING_SIGNAL_EN.test(title) &&
      !HIRING_SIGNAL_ZH.test(title))
  ) {
    return {
      kind: "career-landing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["career-landing-page"],
      isAtsPosting: false,
      originType: "career-site",
    };
  }

  if (COMPANY_WIDE_HIRING_ANNOUNCEMENT.test(combined)) {
    return {
      kind: "career-landing-page",
      confidence: "inferred",
      accepted: false,
      signals: ["company-wide-hiring-announcement"],
      isAtsPosting: false,
      originType: "career-site",
    };
  }

  const isCareerHost = /^(?:careers|jobs|apply|talent|hiring)\./i.test(host);
  const hasIndividualJobPath =
    /\/(?:jobs?|careers?|positions?|postings?|openings?|requisitions?|vacancies|listing|roles?)\/[^/]+$/i.test(
      path,
    ) &&
    !/\/(?:apply|search|list|all|openings|jobs|careers|index)$/i.test(path) &&
    !CATEGORY_JOB_PATH_SEGMENT.test(path);
  const hasRole = ROLE_TITLE_SIGNAL.test(combined);
  const hasHiring =
    HIRING_SIGNAL_EN.test(combined) || HIRING_SIGNAL_ZH.test(combined);
  const hasComp = COMPENSATION_EVIDENCE.test(combined);

  if (
    !EXPLICIT_UNPAID_SIGNAL.test(combined) &&
    !BOUNTY_DISCUSSION_SIGNAL.test(combined)
  ) {
    if (BOUNTY_KEYWORDS.test(combined) && hasComp) {
      signals.push("web-bounty-with-compensation");
      return {
        kind: "bounty",
        confidence: "inferred",
        accepted: true,
        signals,
        inferredEmploymentType: "paid-open-source",
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    if (PAID_OSS_KEYWORDS.test(combined) && hasComp) {
      signals.push("web-paid-open-source-with-compensation");
      return {
        kind: "paid-open-source",
        confidence: "inferred",
        accepted: true,
        signals,
        inferredEmploymentType: "paid-open-source",
        isAtsPosting: false,
        originType: "open-source",
      };
    }
  }
  if ((isCareerHost && path !== "/") || hasIndividualJobPath || hasJobIdParam) {
    if (hasRole || hasHiring) {
      signals.push("career-site-posting-url");
      return {
        kind: "job-posting",
        confidence: "inferred",
        accepted: true,
        signals,
        isAtsPosting: false,
        originType: "career-site",
      };
    }
    return {
      kind: "uncertain",
      confidence: "unknown",
      accepted: false,
      signals: ["career-url-weak-role-signal"],
      isAtsPosting: false,
      originType: "career-site",
    };
  }

  if (FREELANCE_SIGNAL.test(combined) && hasRole && hasHiring) {
    signals.push("web-freelance-opportunity");
    return {
      kind: "freelance-opportunity",
      confidence: "inferred",
      accepted: true,
      signals,
      inferredEmploymentType: "freelance",
      isAtsPosting: false,
      originType: "web",
    };
  }

  if (hasHiring && hasRole) {
    signals.push("web-recruitment-post");
    return {
      kind: "recruitment-post",
      confidence: "inferred",
      accepted: true,
      signals,
      isAtsPosting: false,
      originType: "web",
    };
  }

  if ((hasRole && hasComp) || hasHiring) {
    return {
      kind: "uncertain",
      confidence: "unknown",
      accepted: false,
      signals: ["weak-opportunity-signal"],
      isAtsPosting: false,
      originType: "web",
    };
  }

  return {
    kind: "unrelated",
    confidence: "confirmed",
    accepted: false,
    signals: ["no-opportunity-evidence"],
    isAtsPosting: false,
    originType: "web",
  };
}

export function candidateMatchesPlan(
  classification: CandidateClassification,
  plan: DiscoveryPlan,
): boolean {
  if (!classification.accepted) {
    if (
      classification.kind === "uncertain" &&
      plan.includeUncertainCandidates
    ) {
      return true;
    }
    return false;
  }
  if (
    plan.scopes.includes("web") ||
    plan.scopes.includes("custom") ||
    plan.explicitIncludeDomains
  ) {
    return true;
  }
  for (const scope of plan.scopes) {
    if (scope === "ats" && classification.isAtsPosting) return true;
    if (
      scope === "career-sites" &&
      (classification.originType === "career-site" ||
        classification.kind === "job-posting" ||
        classification.kind === "recruitment-post")
    )
      return true;
    if (
      scope === "job-boards" &&
      (classification.originType === "job-board" ||
        classification.kind === "job-posting")
    )
      return true;
    if (
      scope === "community" &&
      (classification.originType === "community" ||
        classification.kind === "recruitment-post" ||
        classification.kind === "freelance-opportunity")
    )
      return true;
    if (
      scope === "open-source" &&
      (classification.kind === "bounty" ||
        classification.kind === "paid-open-source")
    )
      return true;
  }
  return false;
}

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
  extraEvidence?: { field: string; excerpt: string; status?: FieldState }[];
}): JobOpportunity {
  const {
    provider,
    url,
    title,
    excerpt,
    retrievedAt,
    classification,
    discoveryScope,
    extraEvidence = [],
  } = input;
  const evidence: { field: string; excerpt: string; status?: FieldState }[] = [
    ...extraEvidence,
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
      [title, excerpt].filter(Boolean).join(" "),
    );
    if (compMatch) {
      evidence.push({
        field: "compensation_evidence",
        excerpt: compMatch[0],
        status: classification.confidence,
      });
    }
  }
  const job = opportunity(title, {
    provider,
    postingId: deriveWebPostingId(url),
    url: url.href,
    retrievedAt,
    evidence,
  });
  setFieldState(job, "candidateClassification", classification.confidence);
  if (
    classification.isAtsPosting ||
    classification.originType === "job-board" ||
    classification.originType === "career-site"
  ) {
    job.applicationUrl = url.href;
  }
  applyDescriptionContent(job, excerpt);
  if (classification.inferredEmploymentType && job.employmentTypes === null) {
    job.employmentTypes = [classification.inferredEmploymentType];
    setFieldState(job, "employmentTypes", "inferred");
    job.sources[0]!.evidence.push({
      field: "employmentTypes",
      excerpt: classification.signals.join(", ") || classification.kind,
      status: "inferred",
    });
  }
  enrichOpportunityFromText(job, { title: job.title, text: excerpt });
  return job;
}

const CAREER_SITE_QUERY_HINT = /\b(?:careers?|job\s+openings?|jobs?)\b/i;
const COMMUNITY_QUERY_HINT =
  /\b(?:hiring|freelance|contractor|contract|referral)\b|(?:招聘|诚聘|急招|内推|招人|外包)/i;
const PAID_OSS_QUERY_HINT =
  /\b(?:bounty|bounties|grant|grants|fellowship|paid\s+open[- ]?source|stipend)\b|(?:悬赏|赏金|付费开源|开源资助)/i;

/**
 * Shape query phrasing lightly and deterministically while preserving search intent.
 * - In `combined` mode, preserves existing open-web shaping behavior unchanged.
 * - In `per-scope` mode, applies minimal scope-appropriate hints only when the
 *   original query does not already express them.
 */
export function shapeScopedQuery(
  baseQuery: string,
  plan: DiscoveryPlan,
): string {
  const trimmed = cleanText(baseQuery);
  if (plan.scopeStrategy === "per-scope" && plan.requestedScope) {
    switch (plan.requestedScope) {
      case "career-sites":
        return CAREER_SITE_QUERY_HINT.test(trimmed)
          ? trimmed
          : `${trimmed} job opening careers`;
      case "community":
        return COMMUNITY_QUERY_HINT.test(trimmed)
          ? trimmed
          : `${trimmed} hiring`;
      case "open-source":
        return PAID_OSS_QUERY_HINT.test(trimmed)
          ? trimmed
          : `${trimmed} paid open source bounty grant`;
      case "ats":
      case "job-boards":
      case "web":
      case "custom":
        return trimmed;
    }
  }
  if (plan.includeDomains && plan.includeDomains.length > 0) return trimmed;
  if (plan.scopes.includes("web")) return trimmed;
  if (plan.scopes.length === 1 && plan.scopes[0] === "career-sites") {
    return `${trimmed} job opening careers`;
  }
  if (plan.scopes.includes("open-source") && !plan.scopes.includes("ats")) {
    return `${trimmed} paid open source bounty grant`;
  }
  return trimmed;
}

/**
 * Construct a Firecrawl `/v2/search` query string using documented `site:` /
 * `-site:` operators while strictly respecting Firecrawl's 500-character query cap.
 * Reserves room for explicit `-site:` exclusions so exclusions are never dropped
 * behind long domain allowlists.
 */
export function buildFirecrawlQuery(
  baseQuery: string,
  plan: DiscoveryPlan,
  maxLength = 500,
): string {
  const shaped = shapeScopedQuery(baseQuery, plan).slice(0, maxLength);
  const exclusions = plan.excludeDomains
    .map((d) => `-site:${d.replace(/^\*\./, "")}`)
    .filter((clause) => clause.length < 80);

  const fittingExclusions: string[] = [];
  let exclusionReserve = 0;
  for (const ex of exclusions) {
    if (shaped.length + exclusionReserve + 1 + ex.length <= maxLength) {
      fittingExclusions.push(ex);
      exclusionReserve += 1 + ex.length;
    }
  }

  const maxBeforeExclusions = maxLength - exclusionReserve;
  let query = shaped;
  if (plan.includeDomains && plan.includeDomains.length > 0) {
    const clauses: string[] = [];
    for (const domain of plan.includeDomains) {
      const clause = `site:${domain.replace(/^\*\./, "")}`;
      const candidate =
        clauses.length === 0
          ? `${shaped} ${clause}`
          : `${shaped} (${[...clauses, clause].join(" OR ")})`;
      if (candidate.length > maxBeforeExclusions) break;
      clauses.push(clause);
    }
    if (clauses.length === 1) {
      const candidate = `${shaped} ${clauses[0]}`;
      if (candidate.length <= maxBeforeExclusions) query = candidate;
    } else if (clauses.length > 1) {
      const candidate = `${shaped} (${clauses.join(" OR ")})`;
      if (candidate.length <= maxBeforeExclusions) query = candidate;
    }
  }

  for (const ex of fittingExclusions) {
    if (query.length + 1 + ex.length <= maxLength) {
      query += " " + ex;
    }
  }
  return query.slice(0, maxLength);
}

function normalizeSignatureQuery(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function planAcceptanceKey(plan: DiscoveryPlan): string {
  if (
    plan.scopes.includes("web") ||
    plan.scopes.includes("custom") ||
    plan.explicitIncludeDomains
  ) {
    return "any";
  }
  return [...plan.scopes].sort().join(",");
}

/**
 * Build bounded, deduplicated Core execution units for Exa and Firecrawl.
 * - `combined`: one unit per distinct query variant (preserves v0.1.2 behavior).
 * - `per-scope`: Round-1 original query across all configured scopes before Round-2+
 *   expanded variants, deduplicating equivalent effective discovery requests.
 */
export function planWebDiscoveryExecution(input: {
  strategy: WebSearchScopeStrategy;
  combinedPlan: DiscoveryPlan;
  scopePlans: ReadonlyMap<WebSearchScope, DiscoveryPlan>;
  queries: readonly SearchQuery[];
  maxUnits: number;
  formatEffectiveQuery?: (baseQuery: string, plan: DiscoveryPlan) => string;
}): ProviderExecutionPlan {
  const {
    strategy,
    combinedPlan,
    scopePlans,
    queries,
    maxUnits,
    formatEffectiveQuery = shapeScopedQuery,
  } = input;

  const units: ProviderExecutionUnit[] = [];
  const seenByRequest = new Map<string, Set<string>>();
  const isDuplicatePlan = (queryText: string, plan: DiscoveryPlan): boolean => {
    const reqKey = JSON.stringify([
      normalizeSignatureQuery(formatEffectiveQuery(queryText, plan)),
      [...(plan.includeDomains ?? [])].sort(),
      [...plan.excludeDomains].sort(),
    ]);
    const acceptance = planAcceptanceKey(plan);
    const seenAcceptances = seenByRequest.get(reqKey);
    if (
      seenAcceptances &&
      (seenAcceptances.has("any") || seenAcceptances.has(acceptance))
    ) {
      return true;
    }
    if (!seenAcceptances) {
      seenByRequest.set(reqKey, new Set([acceptance]));
    } else {
      seenAcceptances.add(acceptance);
    }
    return false;
  };

  if (strategy === "combined") {
    for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
      if (units.length >= maxUnits) break;
      const query = queries[queryIndex]!;
      if (isDuplicatePlan(query.text, combinedPlan)) continue;
      units.push({
        id: `combined:${queryIndex}`,
        priority: queryIndex,
        query,
        metadata: { strategy: "combined", queryIndex },
      });
    }
    return {
      strategy: "combined",
      groups: [...combinedPlan.scopes],
      units,
    };
  }

  for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
    const query = queries[queryIndex]!;
    for (const [scope, scopePlan] of scopePlans.entries()) {
      if (units.length >= maxUnits) break;
      if (isDuplicatePlan(query.text, scopePlan)) continue;
      units.push({
        id: `${scope}:${queryIndex}`,
        group: scope,
        priority: queryIndex,
        query,
        metadata: { strategy: "per-scope", scope, queryIndex },
      });
    }
  }

  return {
    strategy: "per-scope",
    groups: [...combinedPlan.scopes],
    units,
  };
}
