import type { JobOpportunity } from "@workspace/core";
import {
  cleanText,
  setFieldState,
  type PorosEmploymentType,
  type PorosSalaryPeriod,
} from "./http.js";

const EXPLICIT_REMOTE =
  /\b(?:100%\s*remote|fully\s+remote|remote[- ]first|work\s+from\s+(?:home|anywhere)|remote\s+(?:position|role|opportunity|only))\b/i;
const LOCATION_REMOTE = /(?:^|[\s,/(|·•-])remote(?=$|[\s,/)|·•-])/i;
const EXPLICIT_ONSITE =
  /\b(?:on[- ]?site\s+only|in[- ]?office\s+only|100%\s+on[- ]?site|must\s+work\s+on[- ]?site)\b/i;

const WORLDWIDE_PATTERN =
  /\b(?:work\s+from\s+anywhere|remote\s*[,(-]?\s*(?:worldwide|global|anywhere)|(?:worldwide|global)\s+remote)\b/i;
const GEO_SCOPES: readonly [RegExp, string][] = [
  [
    /\b(?:remote\s*[-–(,:]\s*(?:us|usa|u\.s\.|united\s+states)\b|(?:us|usa|united\s+states)[- ]only\b|us[- ]based\s+remote|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+(?:the\s+)?(?:us|usa|united\s+states)\b)/i,
    "US",
  ],
  [
    /\b(?:remote\s*[-–(,:]\s*(?:uk|united\s+kingdom)\b|(?:uk|united\s+kingdom)[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+(?:the\s+)?(?:uk|united\s+kingdom)\b)/i,
    "UK",
  ],
  [
    /\b(?:remote\s*[-–(,:]\s*(?:eu|europe|european\s+union)\b|(?:eu|europe)[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+(?:the\s+)?(?:eu|europe)\b)/i,
    "EU",
  ],
  [/\b(?:remote\s*[-–(,:]\s*emea\b|emea[- ]only\b|emea\s+remote)\b/i, "EMEA"],
  [/\b(?:remote\s*[-–(,:]\s*apac\b|apac[- ]only\b|apac\s+remote)\b/i, "APAC"],
  [
    /\b(?:remote\s*[-–(,:]\s*canada\b|canada[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+canada\b)/i,
    "CA",
  ],
  [
    /\b(?:remote\s*[-–(,:]\s*(?:mainland\s+china|china)\b|(?:mainland\s+china|china)[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+(?:mainland\s+)?china\b)/i,
    "CN",
  ],
];

const EMPLOYMENT_PATTERNS: readonly [RegExp, PorosEmploymentType][] = [
  [
    /\b(?:paid\s+open[- ]?source|open[- ]?source\s+(?:bounty|bounties|grant|grants|fellowship))\b/i,
    "paid-open-source",
  ],
  [/\bcontract[- ]to[- ]hire\b/i, "contract-to-hire"],
  [/\b(?:freelance|freelancer)\b/i, "freelance"],
  [/\bpart[- ]time\b/i, "part-time"],
  [
    /\b(?:contract\s+(?:role|position|opportunity|engineer|developer)|independent\s+contractor|1099\s+contract)\b/i,
    "contract",
  ],
  [/\bfull[- ]time\b/i, "full-time"],
];

const VISA_POSITIVE =
  /\b(?:visa\s+sponsorship\s+(?:is\s+)?(?:available|provided|offered)|we\s+(?:offer|provide)\s+(?:work\s+)?visa\s+sponsorship|h-?1b\s+sponsorship\s+(?:is\s+)?(?:available|provided|offered))\b/i;
const VISA_NEGATIVE =
  /\b(?:no\s+visa\s+sponsorship|unable\s+to\s+sponsor|cannot\s+sponsor|not\s+(?:able\s+to\s+)?sponsor\s+(?:work\s+)?visas?|without\s+(?:requiring\s+)?(?:future\s+)?(?:visa\s+)?sponsorship)\b/i;

const SENIORITY_PATTERNS: readonly [RegExp, string][] = [
  [/\b(?:principal|distinguished)\b/i, "principal"],
  [/\bstaff\b/i, "staff"],
  [/\b(?:director|vp|vice\s+president|chief|cto|ceo|cpo)\b/i, "executive"],
  [/\b(?:engineering\s+manager|manager)\b/i, "manager"],
  [/\b(?:tech\s+lead|team\s+lead|lead)\b/i, "lead"],
  [/\b(?:senior|sr\.?)\b/i, "senior"],
  [/\b(?:mid[- ]?level|intermediate)\b/i, "mid"],
  [/\b(?:junior|jr\.?|entry[- ]?level|associate|new\s+grad)\b/i, "entry"],
  [/\b(?:intern|internship)\b/i, "intern"],
];

const SKILL_PATTERNS: readonly [RegExp, string][] = [
  [/\bTypeScript\b/i, "TypeScript"],
  [/\bJavaScript\b/i, "JavaScript"],
  [/\bReact(?:\.js)?\b/i, "React"],
  [/\bNext\.?js\b/i, "Next.js"],
  [/\bVue(?:\.js)?\b/i, "Vue"],
  [/\bAngular\b/i, "Angular"],
  [/\bSvelte\b/i, "Svelte"],
  [/\bNode\.?js\b/i, "Node.js"],
  [/\bPython\b/i, "Python"],
  [/\bGolang\b/i, "Go"],
  [/\bRust\b/i, "Rust"],
  [/\bJava\b(?!Script)/i, "Java"],
  [/\bKotlin\b/i, "Kotlin"],
  [/\bSwift\b/i, "Swift"],
  [/\bC\+\+(?=\s|$|[,.;/)])/i, "C++"],
  [/\bC#(?=\s|$|[,.;/)])/i, "C#"],
  [/\bPostgreSQL\b|\bPostgres\b/i, "PostgreSQL"],
  [/\bGraphQL\b/i, "GraphQL"],
  [/\bSQL\b/i, "SQL"],
  [/\bDocker\b/i, "Docker"],
  [/\bKubernetes\b|\bK8s\b/i, "Kubernetes"],
  [/\bTerraform\b/i, "Terraform"],
  [/\bAWS\b/, "AWS"],
  [/\bGCP\b|Google\s+Cloud/i, "GCP"],
  [/\bAzure\b/i, "Azure"],
  [/\bTailwind(?:\s+CSS)?\b/i, "Tailwind CSS"],
];

// Only match timezone specifications framed as working-hours/timezone requirements.
const TIMEZONE_REQ_PATTERN =
  /\b(?:(?:work(?:ing)?\s+in|located\s+in|within|between)\s+(?:the\s+)?((?:UTC|GMT)[+-]\d{1,2}(?:\s*(?:to|-|–)\s*(?:UTC|GMT)[+-]\d{1,2})?|(?:US|European|EU|APAC|EMEA)\s+time\s?zones?|(?:EST|EDT|CST|CDT|MST|PST|PDT|CET|CEST|IST|JST|SGT|AEST)(?:\s*[/,-]\s*(?:EST|EDT|CST|CDT|MST|PST|PDT|CET|CEST|IST|JST|SGT|AEST))*)|((?:UTC|GMT)[+-]\d{1,2}\s*(?:to|-|–)\s*(?:UTC|GMT)[+-]\d{1,2})\s+time\s?zones?)/i;

const OVERLAP_PATTERN =
  /\b(?:\d+\+?\s*hours?\s+(?:of\s+)?(?:daily\s+)?overlap\s+with\s+[^.;,\n]{2,50}|overlap\s+with\s+(?:US|EU|EMEA|APAC|EST|EDT|CST|PST|PDT|CET|GMT|UTC)[^.;,\n]{0,40})/i;

const CURRENCY_MAP: Record<string, string> = {
  $: "USD",
  "€": "EUR",
  "£": "GBP",
  USD: "USD",
  EUR: "EUR",
  GBP: "GBP",
  CAD: "CAD",
  AUD: "AUD",
  CHF: "CHF",
  JPY: "JPY",
  SGD: "SGD",
};

const SALARY_PATTERN =
  /(USD|EUR|GBP|CAD|AUD|CHF|SGD|\$|€|£)\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k)?\s*(?:-|–|to)\s*(?:USD|EUR|GBP|CAD|AUD|CHF|SGD|\$|€|£)?\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k)?\s*(?:(?:per|\/)\s*(year|yr|annum|month|mo|week|wk|day|hour|hr)|(annually|yearly|monthly|weekly|daily|hourly))\b/i;

function addEvidence(job: JobOpportunity, field: string, excerpt: string) {
  const source = job.sources[0];
  if (!source) return;
  const cleaned = cleanText(excerpt).slice(0, 200);
  if (!cleaned) return;
  if (!source.evidence.some((e) => e.field === field && e.excerpt === cleaned))
    source.evidence.push({ field, excerpt: cleaned, status: "inferred" });
}

function parsePeriod(raw: string): PorosSalaryPeriod | null {
  const lower = raw.toLowerCase();
  if (["year", "yr", "annum", "annually", "yearly"].includes(lower))
    return "year";
  if (["month", "mo", "monthly"].includes(lower)) return "month";
  if (["week", "wk", "weekly"].includes(lower)) return "week";
  if (["day", "daily"].includes(lower)) return "day";
  if (["hour", "hr", "hourly"].includes(lower)) return "hour";
  return null;
}

/**
 * Conservatively extract inferred signals from untrusted title, location, and body text.
 * Never overwrites confirmed upstream values, never turns unknowns into negative values,
 * never equates remote with worldwide or APAC with Mainland China, and preserves verbatim evidence.
 */
export function enrichOpportunityFromText(
  job: JobOpportunity,
  input: {
    title?: string | null;
    text?: string | null;
    locationText?: string | null;
  },
): void {
  const title = cleanText(input.title ?? job.title ?? "");
  const body = cleanText(input.text ?? "");
  const locationText = cleanText(input.locationText ?? "");
  const combined = [title, locationText, body].filter(Boolean).join(" ");
  if (!combined) return;

  // 1. Remote eligibility (conservative; never infer false from city name alone).
  if (job.remoteEligible === null) {
    const remoteMatch =
      EXPLICIT_REMOTE.exec(combined) ??
      (locationText ? LOCATION_REMOTE.exec(locationText) : null);
    const onsiteMatch = EXPLICIT_ONSITE.exec(combined);
    if (remoteMatch && !onsiteMatch) {
      job.remoteEligible = true;
      setFieldState(job, "remoteEligible", "inferred");
      addEvidence(
        job,
        "remoteEligible",
        locationText && LOCATION_REMOTE.test(locationText)
          ? locationText
          : remoteMatch[0],
      );
    } else if (onsiteMatch && !remoteMatch) {
      job.remoteEligible = false;
      setFieldState(job, "remoteEligible", "inferred");
      addEvidence(job, "remoteEligible", onsiteMatch[0]);
    }
  }

  // 2. Geographic hiring restrictions (explicit only; remote alone stays unknown).
  if (job.geoRestrictions === null) {
    const found: string[] = [];
    const snippets: string[] = [];
    const worldwide = WORLDWIDE_PATTERN.exec(combined);
    if (worldwide) {
      found.push("Worldwide");
      snippets.push(worldwide[0]);
    }
    for (const [pattern, code] of GEO_SCOPES) {
      const match = pattern.exec(combined);
      if (match && !found.includes(code)) {
        found.push(code);
        snippets.push(match[0]);
      }
    }
    if (found.length > 0) {
      job.geoRestrictions = found;
      setFieldState(job, "geoRestrictions", "inferred");
      addEvidence(job, "geoRestrictions", snippets.join("; "));
    }
  }

  // 3. Employment types
  if (job.employmentTypes === null) {
    const types: PorosEmploymentType[] = [];
    const snippets: string[] = [];
    for (const [pattern, value] of EMPLOYMENT_PATTERNS) {
      const match = pattern.exec(combined);
      if (match && !types.includes(value)) {
        types.push(value);
        snippets.push(match[0]);
      }
    }
    if (types.length > 0) {
      job.employmentTypes = types;
      setFieldState(job, "employmentTypes", "inferred");
      addEvidence(job, "employmentTypes", snippets.join("; "));
    }
  }

  // 4. Visa sponsorship (explicit positive or negative only; conflicting -> leave unknown).
  if (job.visaSponsorship === null) {
    const pos = VISA_POSITIVE.exec(combined);
    const neg = VISA_NEGATIVE.exec(combined);
    if (pos && !neg) {
      job.visaSponsorship = true;
      setFieldState(job, "visaSponsorship", "inferred");
      addEvidence(job, "visaSponsorship", pos[0]);
    } else if (neg && !pos) {
      job.visaSponsorship = false;
      setFieldState(job, "visaSponsorship", "inferred");
      addEvidence(job, "visaSponsorship", neg[0]);
    }
  }

  // 5. Seniority (from job title only to avoid false positives in team descriptions).
  if (job.seniority === null && title) {
    for (const [pattern, level] of SENIORITY_PATTERNS) {
      const match = pattern.exec(title);
      if (match) {
        job.seniority = level;
        setFieldState(job, "seniority", "inferred");
        addEvidence(job, "seniority", match[0]);
        break;
      }
    }
  }

  // 6. Required skills
  if (job.requiredSkills === null) {
    const skills: string[] = [];
    for (const [pattern, label] of SKILL_PATTERNS) {
      if (pattern.test(combined) && !skills.includes(label)) skills.push(label);
    }
    if (skills.length > 0) {
      job.requiredSkills = skills;
      setFieldState(job, "requiredSkills", "inferred");
    }
  }

  // 7. Timezone requirements (only when framed as working-hours/timezone requirement).
  if (job.timezones === null && body) {
    const tzMatch = TIMEZONE_REQ_PATTERN.exec(body);
    const extracted = tzMatch?.[1] ?? tzMatch?.[2];
    if (extracted) {
      job.timezones = [cleanText(extracted)];
      setFieldState(job, "timezones", "inferred");
      addEvidence(job, "timezones", tzMatch![0]);
    }
  }

  // 8. Working-hour overlap requirements
  if (job.workingHourOverlap === null && body) {
    const overlapMatch = OVERLAP_PATTERN.exec(body);
    if (overlapMatch) {
      job.workingHourOverlap = [cleanText(overlapMatch[0])];
      setFieldState(job, "workingHourOverlap", "inferred");
      addEvidence(job, "workingHourOverlap", overlapMatch[0]);
    }
  }

  // 9. Salary (only when currency, range, and period are all explicit).
  if (job.salary === null && body) {
    const sal = SALARY_PATTERN.exec(body);
    if (sal) {
      const currency = CURRENCY_MAP[sal[1]!.toUpperCase()] ?? null;
      const period = parsePeriod(sal[6] ?? sal[7] ?? "");
      const minNum = Number(sal[2]!.replace(/,/g, "")) * (sal[3] ? 1000 : 1);
      const maxNum = Number(sal[4]!.replace(/,/g, "")) * (sal[5] ? 1000 : 1);
      if (
        currency &&
        period &&
        Number.isFinite(minNum) &&
        Number.isFinite(maxNum) &&
        minNum <= maxNum
      ) {
        job.salary = { min: minNum, max: maxNum, currency, period };
        setFieldState(job, "salary", "inferred");
        addEvidence(job, "salary", sal[0]);
      }
    }
  }
}
