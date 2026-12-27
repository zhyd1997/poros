// Only strip known tracking/analytics parameters; preserve functional query parameters.
const TRACKING_PARAMS =
  /^(?:utm_[a-z0-9_]+|gclid|fbclid|msclkid|mc_cid|mc_eid|ref|ref_src|trk|trkinfo|lever-origin|lever-source|gh_src|iis|iisn|_ga|_gl)$/i;

const ID_PARAMS = [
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

const GREENHOUSE_US_HOSTS = new Set([
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
]);
const GREENHOUSE_EU_HOSTS = new Set([
  "boards.eu.greenhouse.io",
  "job-boards.eu.greenhouse.io",
]);
const LEVER_HOSTS = new Set(["jobs.lever.co", "jobs.eu.lever.co"]);
const UUID_SEGMENT =
  "[a-f\\d]{8}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{12}";
const LEVER_PATH = new RegExp(`^/[\\w-]+/${UUID_SEGMENT}(?:/apply)?$`, "i");
const ASHBY_PATH = new RegExp(
  `^/[\\w-]+/${UUID_SEGMENT}(?:/application)?$`,
  "i",
);

interface CanonicalUrlRule {
  match: (url: URL) => boolean;
  transform: (url: URL) => string;
}

const KNOWN_HOST_RULES: readonly CanonicalUrlRule[] = [
  // Canonicalize equivalent Greenhouse board hostnames (preserving US vs EU regions).
  {
    match: (u) =>
      GREENHOUSE_US_HOSTS.has(u.hostname) &&
      /^\/[\w-]+\/jobs\/\d+$/i.test(u.pathname),
    transform: (u) => {
      u.hostname = "boards.greenhouse.io";
      return u.href;
    },
  },
  {
    match: (u) =>
      GREENHOUSE_EU_HOSTS.has(u.hostname) &&
      /^\/[\w-]+\/jobs\/\d+$/i.test(u.pathname),
    transform: (u) => {
      u.hostname = "boards.eu.greenhouse.io";
      return u.href;
    },
  },
  {
    match: (u) => LEVER_HOSTS.has(u.hostname) && LEVER_PATH.test(u.pathname),
    transform: (u) => {
      u.pathname = u.pathname.replace(/\/apply$/i, "");
      return u.href;
    },
  },
  {
    match: (u) =>
      u.hostname === "jobs.ashbyhq.com" && ASHBY_PATH.test(u.pathname),
    transform: (u) => {
      u.pathname = u.pathname.replace(/\/application$/i, "");
      return u.href;
    },
  },
  {
    match: (u) =>
      u.hostname === "jobs.smartrecruiters.com" &&
      /^\/[\w-]+\/[^/]+$/i.test(u.pathname),
    transform: (u) => u.href,
  },
  {
    match: (u) =>
      u.hostname.endsWith(".myworkdayjobs.com") &&
      /\/job\/[^/]+/i.test(u.pathname),
    transform: (u) => {
      u.pathname = u.pathname.replace(/\/apply$/i, "");
      return u.href;
    },
  },
  {
    match: (u) =>
      u.hostname === "apply.workable.com" &&
      /^\/[\w-]+\/j\/[a-z0-9]+$/i.test(u.pathname),
    transform: (u) => u.href,
  },
  {
    match: (u) =>
      u.hostname.endsWith(".recruitee.com") && /^\/o\/[^/]+$/i.test(u.pathname),
    transform: (u) => u.href,
  },
  {
    match: (u) =>
      u.hostname.endsWith(".teamtailor.com") &&
      /^\/jobs\/[^/]+$/i.test(u.pathname),
    transform: (u) => u.href,
  },
  {
    match: (u) =>
      u.hostname === "github.com" &&
      /^\/[\w.-]+\/[\w.-]+\/(?:issues|discussions)\/\d+$/i.test(u.pathname),
    transform: (u) => u.href,
  },
  {
    match: (u) =>
      u.hostname === "news.ycombinator.com" &&
      u.pathname === "/item" &&
      /^\d+$/.test(u.searchParams.get("id") ?? ""),
    transform: (u) =>
      `https://news.ycombinator.com/item?id=${u.searchParams.get("id")}`,
  },
  {
    match: (u) =>
      (u.hostname === "v2ex.com" || u.hostname === "www.v2ex.com") &&
      /^\/t\/\d+$/i.test(u.pathname),
    transform: (u) => {
      u.hostname = "v2ex.com";
      u.search = "";
      return u.href;
    },
  },
  {
    match: (u) =>
      (u.hostname === "eleduck.com" || u.hostname === "www.eleduck.com") &&
      /^\/posts\/[^/]+$/i.test(u.pathname),
    transform: (u) => {
      u.hostname = "eleduck.com";
      return u.href;
    },
  },
];

const GENERIC_LANDING_PATH =
  /\/(?:apply|search|list|all|openings|jobs|careers|positions)$/i;
const SPECIFIC_POSTING_PATH =
  /\/(?:jobs?|positions?|postings?|openings?|careers|requisitions?|vacancies|listing)\/[^/]+$/i;

function parseCleanedUrl(raw: string): URL | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  for (const key of new URLSearchParams(url.search).keys()) {
    if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  const path = url.pathname;
  let end = path.length;
  while (end > 1 && path[end - 1] === "/") end--;
  if (end !== path.length) url.pathname = path.slice(0, end);
  return url;
}

// Only specific postings can establish a match. Other cleaned links are
// useful for origin corroboration and legacy opportunity IDs.
export function urlIdentity(raw: string) {
  const url = parseCleanedUrl(raw);
  const posting = url ? postingKey(url) : null;
  const landing =
    !posting &&
    !!url &&
    (url.pathname === "/" || GENERIC_LANDING_PATH.test(url.pathname));
  return { posting, origin: posting ?? url?.href ?? raw, landing };
}

/**
 * Compute a canonical deduplication URL identity without mutating stored
 * original application URLs or source URLs. Returns `null` for generic board,
 * search, or career landing pages that cannot uniquely identify a requisition.
 */
export function canonicalPostingUrl(raw: string): string | null {
  const url = parseCleanedUrl(raw);
  return url ? postingKey(url) : null;
}

function postingKey(url: URL): string | null {
  for (const rule of KNOWN_HOST_RULES) {
    if (rule.match(url)) return rule.transform(url);
  }

  const hasIdParam = ID_PARAMS.some((key) => url.searchParams.get(key));
  if (GENERIC_LANDING_PATH.test(url.pathname) && !hasIdParam) return null;
  // Generic board and application landing pages cannot establish identity.
  if (!SPECIFIC_POSTING_PATH.test(url.pathname) && !hasIdParam) return null;
  return url.href;
}
