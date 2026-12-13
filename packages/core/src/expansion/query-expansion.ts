import { z } from "zod";
import type { ExpansionMetadata, SearchError } from "../result.js";
import { emptyUsage } from "../page.js";
import {
  distinctExpansions,
  expansionResultSchema,
  expansionUsageSchema,
  type LlmSelection,
  type QueryExpander,
} from "../expansion.js";
import { untilAbort } from "../engine/search-clock.js";
import type { SearchRuntimeContext } from "../engine/search-context.js";

export interface QueryExpansionOutcome {
  metadata: ExpansionMetadata;
  errors: SearchError[];
  variants: string[];
}

export async function expandQuery(
  expander: QueryExpander,
  selection: LlmSelection,
  query: string,
  runtime: SearchRuntimeContext,
): Promise<QueryExpansionOutcome> {
  const usage = emptyUsage();
  const metadata: ExpansionMetadata = {
    ...selection,
    status: "fallback",
    additionalQueries: 0,
    usage,
  };
  const errors: SearchError[] = [];
  let variants: string[] = [];
  const timeout = new AbortController();
  // Reserve time for the original query when the model stalls.
  const remaining = runtime.deadline - runtime.time.monotonic();
  const timeoutMs = Math.min(
    runtime.policy.timeoutMs,
    Math.max(0, Math.floor(remaining / 2)),
  );
  const signal = AbortSignal.any([timeout.signal, runtime.signal]);
  const clear = runtime.time.schedule(() => timeout.abort(), timeoutMs);
  let code: SearchError["code"] = "unavailable";

  try {
    if (timeoutMs === 0) timeout.abort();
    const response = await untilAbort(() => {
      usage.modelInvocations++;
      return expander.expand(query, { model: selection.model, signal });
    }, signal);
    code = "invalid-response";
    // Even when the model returns malformed queries, account for valid usage.
    const reported = z
      .object({ usage: expansionUsageSchema })
      .safeParse(response);
    if (reported.success) {
      const metrics = reported.data.usage;
      usage.inputTokens = metrics.inputTokens ?? null;
      usage.outputTokens = metrics.outputTokens ?? null;
      usage.reportedCost = metrics.reportedCost ?? null;
      usage.estimatedCost = metrics.estimatedCost ?? null;
    }
    const result = expansionResultSchema.parse(response);
    variants = distinctExpansions(query, result.queries);
    metadata.additionalQueries = variants.length;
    metadata.status = variants.length ? "expanded" : "unchanged";
  } catch {
    if (timeout.signal.aborted || runtime.deadlineController.signal.aborted) {
      code = "timeout";
    } else if (runtime.signal.aborted) {
      code = "cancelled";
    }
    errors.push({
      stage: "query-expansion",
      provider: null,
      code,
      message: "Query expansion " + code,
      retryable: false,
    });
  } finally {
    clear();
  }

  return { metadata, errors, variants };
}
