import {
  createDateOnlyPublicationWindow,
  isValidIsoCalendarDate,
  type JobOpportunity,
} from "@workspace/core";
import { cleanText, setFieldState } from "../http.js";
import type { ExtractionContext } from "./shared.js";

const MONTHS: Record<string, string> = {
  jan: "01",
  january: "01",
  feb: "02",
  february: "02",
  mar: "03",
  march: "03",
  apr: "04",
  april: "04",
  may: "05",
  jun: "06",
  june: "06",
  jul: "07",
  july: "07",
  aug: "08",
  august: "08",
  sep: "09",
  sept: "09",
  september: "09",
  oct: "10",
  october: "10",
  nov: "11",
  november: "11",
  dec: "12",
  december: "12",
};

const ISO_DATE_AFTER_LABEL =
  /\b(?:date\s+posted|posted(?:\s+on)?|published(?:\s+on)?)\s*[:：-]?\s*(\d{4}-\d{2}-\d{2})\b/i;
const ZH_DATE_AFTER_LABEL =
  /(?:发布时间|发布日期|发布于|刊登日期)\s*[:：-]?\s*(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/;
const EN_MONTH_DATE_AFTER_LABEL =
  /\b(?:date\s+posted|posted(?:\s+on)?|published(?:\s+on)?)\s*[:：-]?\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i;
const EN_DAY_MONTH_DATE_AFTER_LABEL =
  /\b(?:date\s+posted|posted(?:\s+on)?|published(?:\s+on)?)\s*[:：-]?\s*(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?),?\s+(\d{4})\b/i;
const RELATIVE_POSTED_EN =
  /\bposted\s+((?:just\s+now|today|yesterday|(?:over\s+|more\s+than\s+)?\d+\+?\s*(?:minutes?|mins?|hours?|hrs?|days?|weeks?|months?)\s+ago|(?:a|an)\s+(?:minute|hour|day|week|month)\s+ago))\b/i;
const RELATIVE_POSTED_ZH =
  /(?:发布于|发布时间[:：]?)\s*((?:刚刚|刚才|今天|昨天|(?:超过)?\d+\+?\s*(?:分钟|小时|天|周|个月)(?:前|以上)))/;

export type VisiblePublicationSignal =
  | {
      readonly kind: "date-only";
      readonly dateOnly: string;
      readonly excerpt: string;
    }
  | {
      readonly kind: "relative";
      readonly phrase: string;
      readonly excerpt: string;
    };

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function validDateSignal(
  dateOnly: string,
  excerpt: string,
): VisiblePublicationSignal | null {
  return isValidIsoCalendarDate(dateOnly)
    ? { kind: "date-only", dateOnly, excerpt: excerpt.slice(0, 128) }
    : null;
}

const DATE_MATCHERS: readonly ((
  text: string,
) => VisiblePublicationSignal | null)[] = [
  (text) => {
    const m = ISO_DATE_AFTER_LABEL.exec(text);
    return m ? validDateSignal(m[1]!, m[0]) : null;
  },
  (text) => {
    const m = ZH_DATE_AFTER_LABEL.exec(text);
    return m
      ? validDateSignal(
          `${Number(m[1])}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`,
          m[0],
        )
      : null;
  },
  (text) => {
    const m = EN_MONTH_DATE_AFTER_LABEL.exec(text);
    const month = m ? MONTHS[m[1]!.toLowerCase()] : undefined;
    return m && month
      ? validDateSignal(`${Number(m[3])}-${month}-${pad2(Number(m[2]))}`, m[0])
      : null;
  },
  (text) => {
    const m = EN_DAY_MONTH_DATE_AFTER_LABEL.exec(text);
    const month = m ? MONTHS[m[2]!.toLowerCase()] : undefined;
    return m && month
      ? validDateSignal(`${Number(m[3])}-${month}-${pad2(Number(m[1]))}`, m[0])
      : null;
  },
];

function matchRelativeSignal(text: string): VisiblePublicationSignal | null {
  for (const pattern of [RELATIVE_POSTED_EN, RELATIVE_POSTED_ZH]) {
    const match = pattern.exec(text);
    if (match) {
      return {
        kind: "relative",
        phrase: match[1]!.trim(),
        excerpt: match[0].slice(0, 128),
      };
    }
  }
  return null;
}

/**
 * Conservatively extract explicit visible publication-date evidence from
 * untrusted job text.
 */
export function extractVisiblePublicationSignal(
  rawText: string,
): VisiblePublicationSignal | null {
  const text = cleanText(rawText);
  if (!text) return null;
  for (const matcher of DATE_MATCHERS) {
    const signal = matcher(text);
    if (signal) return signal;
  }
  return matchRelativeSignal(text);
}

/**
 * Attach conservative inferred publication-date evidence extracted from
 * visible listing text when structured publication metadata is absent.
 * Never overwrites existing `publishedAt`, `publishedWindow`, or
 * `relative_posted_at` evidence.
 */
export function extractVisiblePublicationDate(
  job: JobOpportunity,
  ctx: ExtractionContext,
): void {
  if (
    job.publishedAt !== null ||
    (job.publishedWindow && job.publishedWindow.precision !== "unknown") ||
    job.sources.some((s) =>
      s.evidence.some((e) => e.field === "relative_posted_at"),
    )
  ) {
    return;
  }

  const signal = extractVisiblePublicationSignal(ctx.body);
  if (!signal) return;

  if (signal.kind === "date-only") {
    const win = createDateOnlyPublicationWindow(signal.dateOnly);
    if (!win) return;
    job.publishedWindow = win;
    setFieldState(job, "publishedAt", "inferred");
    job.sources[0]?.evidence.push({
      field: "visible_published_date",
      excerpt: signal.excerpt,
      status: "inferred",
    });
    return;
  }

  job.sources[0]?.evidence.push({
    field: "relative_posted_at",
    excerpt: signal.phrase,
    status: "inferred",
  });
}
