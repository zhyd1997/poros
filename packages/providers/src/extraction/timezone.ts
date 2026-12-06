import type { JobOpportunity } from "@workspace/core";
import { cleanText, setFieldState } from "../http.js";
import { addInferredEvidence, type ExtractionContext } from "./shared.js";

// Only match timezone specifications framed as working-hours/timezone requirements,
// never casual HQ timezone mentions like "Our headquarters operates on PST".
const TIMEZONE_REQ_PATTERN =
  /\b(?:(?:work(?:ing)?\s+in|located\s+in|within|between)\s+(?:the\s+)?((?:UTC|GMT)[+-]\d{1,2}(?:\s*(?:to|-|–)\s*(?:UTC|GMT)[+-]\d{1,2})?|(?:US|European|EU|APAC|EMEA)\s+time\s?zones?|(?:EST|EDT|CST|CDT|MST|PST|PDT|CET|CEST|IST|JST|SGT|AEST)(?:\s*[/,-]\s*(?:EST|EDT|CST|CDT|MST|PST|PDT|CET|CEST|IST|JST|SGT|AEST))*)|((?:UTC|GMT)[+-]\d{1,2}\s*(?:to|-|–)\s*(?:UTC|GMT)[+-]\d{1,2})\s+time\s?zones?)/i;

const OVERLAP_PATTERN =
  /\b(?:\d+\+?\s*hours?\s+(?:of\s+)?(?:daily\s+)?overlap\s+with\s+[^.;,\n]{2,50}|overlap\s+with\s+(?:US|EU|EMEA|APAC|EST|EDT|CST|PST|PDT|CET|GMT|UTC)[^.;,\n]{0,40})/i;

export function extractTimezoneAndOverlap(
  job: JobOpportunity,
  ctx: ExtractionContext,
): void {
  if (!ctx.body) return;

  if (job.timezones === null) {
    const tzMatch = TIMEZONE_REQ_PATTERN.exec(ctx.body);
    const extracted = tzMatch?.[1] ?? tzMatch?.[2];
    if (extracted) {
      job.timezones = [cleanText(extracted)];
      setFieldState(job, "timezones", "inferred");
      addInferredEvidence(job, "timezones", tzMatch![0]);
    }
  }

  if (job.workingHourOverlap === null) {
    const overlapMatch = OVERLAP_PATTERN.exec(ctx.body);
    if (overlapMatch) {
      job.workingHourOverlap = [cleanText(overlapMatch[0])];
      setFieldState(job, "workingHourOverlap", "inferred");
      addInferredEvidence(job, "workingHourOverlap", overlapMatch[0]);
    }
  }
}
