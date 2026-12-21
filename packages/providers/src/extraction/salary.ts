import type { JobOpportunity } from "@workspace/core";
import { setFieldState, type PorosSalaryPeriod } from "../http.js";
import { addInferredEvidence, type ExtractionContext } from "./shared.js";

const EXPLICIT_CURRENCY_MAP: Record<string, string> = {
  US$: "USD",
  USD: "USD",
  CA$: "CAD",
  CAD$: "CAD",
  C$: "CAD",
  CAD: "CAD",
  A$: "AUD",
  AUD$: "AUD",
  AUD: "AUD",
  S$: "SGD",
  SGD$: "SGD",
  SGD: "SGD",
  HK$: "HKD",
  HKD$: "HKD",
  HKD: "HKD",
  NZ$: "NZD",
  NZD: "NZD",
  "€": "EUR",
  EUR: "EUR",
  "£": "GBP",
  GBP: "GBP",
  CHF: "CHF",
  JPY: "JPY",
  RMB: "CNY",
  CNY: "CNY",
};

// If a bare `$` is used in a non-US dollar country context without explicit USD,
// leave currency null rather than assuming USD.
const NON_USD_DOLLAR_CONTEXT =
  /\b(?:canada|canadian|toronto|vancouver|montreal|australia|australian|sydney|melbourne|singapore|hong\s+kong|new\s+zealand|auckland)\b/i;

const SALARY_PATTERN =
  /(USD|EUR|GBP|CAD\$?|AUD\$?|CHF|SGD\$?|HKD\$?|NZD|RMB|CNY|US\$|CA\$|C\$|A\$|S\$|HK\$|NZ\$|\$|€|£)\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k)?\s*(?:-|–|to)\s*(?:USD|EUR|GBP|CAD\$?|AUD\$?|CHF|SGD\$?|HKD\$?|NZD|RMB|CNY|US\$|CA\$|C\$|A\$|S\$|HK\$|NZ\$|\$|€|£)?\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k)?\s*(?:(?:per|\/)\s*(year|yr|annum|month|mo|week|wk|day|hour|hr)|(annually|yearly|monthly|weekly|daily|hourly))\b/i;

const ZH_MONTHLY_SALARY =
  /(?:薪资|月薪)\s*[：:]?\s*(?:RMB|CNY|¥)?\s*(\d{1,3})\s*[kK]\s*[-–~]\s*(\d{1,3})\s*[kK](?:\s*[/每]?\s*月)?/i;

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

function resolveCurrency(
  rawSymbol: string,
  job: JobOpportunity,
  locationText: string,
): string | null {
  const upper = rawSymbol.toUpperCase();
  if (upper !== "$") return EXPLICIT_CURRENCY_MAP[upper] ?? null;
  const contextText = [
    locationText,
    ...(job.locations ?? []),
    ...(job.geoRestrictions ?? []),
  ].join(" ");
  return NON_USD_DOLLAR_CONTEXT.test(contextText) ? null : "USD";
}

function tryExtractEnglishSalary(
  job: JobOpportunity,
  ctx: ExtractionContext,
): boolean {
  const sal = SALARY_PATTERN.exec(ctx.body);
  if (!sal) return false;
  const period = parsePeriod(sal[6] ?? sal[7] ?? "");
  const minNum = Number(sal[2]!.replace(/,/g, "")) * (sal[3] ? 1000 : 1);
  const maxNum = Number(sal[4]!.replace(/,/g, "")) * (sal[5] ? 1000 : 1);
  if (
    !period ||
    !Number.isFinite(minNum) ||
    !Number.isFinite(maxNum) ||
    minNum > maxNum
  ) {
    return false;
  }
  const currency = resolveCurrency(sal[1]!, job, ctx.locationText);
  job.salary = { min: minNum, max: maxNum, currency, period };
  setFieldState(job, "salary", "inferred");
  addInferredEvidence(job, "salary", sal[0]);
  return true;
}

function tryExtractZhSalary(job: JobOpportunity, body: string): void {
  const zh = ZH_MONTHLY_SALARY.exec(body);
  if (!zh) return;
  const minNum = Number(zh[1]) * 1000;
  const maxNum = Number(zh[2]) * 1000;
  if (!Number.isFinite(minNum) || !Number.isFinite(maxNum) || minNum > maxNum) {
    return;
  }
  job.salary = { min: minNum, max: maxNum, currency: "CNY", period: "month" };
  setFieldState(job, "salary", "inferred");
  addInferredEvidence(job, "salary", zh[0]);
}

/**
 * Conservatively extract salary ranges while respecting `$` currency ambiguity.
 */
export function extractSalary(
  job: JobOpportunity,
  ctx: ExtractionContext,
): void {
  if (job.salary !== null || !ctx.body) return;
  if (!tryExtractEnglishSalary(job, ctx)) {
    tryExtractZhSalary(job, ctx.body);
  }
}
