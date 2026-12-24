import { observationsSchema, followUpSchema } from "./follow-up.js";
import { z } from "zod";
import type { SearchError, UsageMetrics } from "./result.js";

const count = z.int().nonnegative();
const cost = z.object({
  amount: z.number().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export const pageSchema = z.object({
  opportunities: z.array(z.unknown()),
  seeds: followUpSchema.shape.urls.optional(),
  observations: observationsSchema.optional(),
  upstreamTotal: z.int().nonnegative().optional(),
  nextCursor: z.string().min(1).nullable(),
  errors: z.array(
    z.object({
      code: z.enum([
        "invalid-response",
        "unauthorized",
        "rate-limited",
        "timeout",
        "cancelled",
        "unavailable",
        "invalid-request",
      ]),
      retryable: z.boolean(),
      retryAfterMs: count.optional(),
    }),
  ),
  usage: z.object({
    requests: count,
    retries: count,
    modelInvocations: count,
    inputTokens: count.nullable(),
    outputTokens: count.nullable(),
    reportedCost: cost.nullable(),
    estimatedCost: cost.extend({ basis: z.string().min(1) }).nullable(),
  }),
});
export function emptyUsage(): UsageMetrics {
  return {
    requests: 0,
    retries: 0,
    modelInvocations: 0,
    inputTokens: null,
    outputTokens: null,
    reportedCost: null,
    estimatedCost: null,
  };
}
export function totalUsage(entries: UsageMetrics[]): UsageMetrics {
  const total = emptyUsage();
  for (const metric of entries) {
    total.requests += metric.requests;
    total.retries += metric.retries;
    total.modelInvocations += metric.modelInvocations;
  }
  for (const key of ["inputTokens", "outputTokens"] as const) {
    const relevant = entries.filter(
      (item) => item.modelInvocations > 0 || item[key] !== null,
    );
    if (relevant.length && relevant.every((item) => item[key] !== null))
      total[key] = relevant.reduce((sum, item) => sum + item[key]!, 0);
  }
  const billable = entries.filter(
    (item) =>
      item.requests ||
      item.modelInvocations ||
      item.reportedCost ||
      item.estimatedCost,
  );
  for (const key of ["reportedCost", "estimatedCost"] as const) {
    const first = billable[0]?.[key];
    if (
      first &&
      billable.every(
        (item) =>
          item[key]?.currency === first.currency &&
          (key !== "estimatedCost" ||
            item.estimatedCost?.basis === billable[0]?.estimatedCost?.basis),
      )
    ) {
      Object.assign(total, {
        [key]: {
          ...first,
          amount: billable.reduce((sum, item) => sum + item[key]!.amount, 0),
        },
      });
    }
  }
  return total;
}
export function diagnostic(
  provider: string,
  code: SearchError["code"],
  retryable = false,
  retryAfterMs?: number,
  scope?: string,
): SearchError {
  // Adapter messages and thrown exceptions may contain sensitive upstream data.
  return {
    provider,
    ...(scope === undefined ? {} : { scope }),
    code,
    message: "Provider " + code,
    retryable,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}
