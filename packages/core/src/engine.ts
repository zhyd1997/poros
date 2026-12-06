import { z } from "zod";
import {
  ProviderRegistry,
  supportedFilters,
  type SearchProvider,
} from "./provider.js";
import {
  EXECUTION_LIMITS,
  searchRequestSchema,
  executionPolicySchema,
  providerId,
  type SearchPlan,
  type SearchRequest,
  type SearchQuery,
  type ExecutionPolicy,
} from "./request.js";
import {
  jobOpportunitySchema,
  type ProviderExecution,
  type ExpansionMetadata,
  type SearchError,
  type JobOpportunity,
  type SearchResult,
  type UsageMetrics,
} from "./result.js";
import { diagnostic, emptyUsage, pageSchema, totalUsage } from "./page.js";
import { processJobs } from "./processing.js";
import { transferSearchableContent } from "./keywords.js";

import {
  distinctExpansions,
  expansionResultSchema,
  expansionUsageSchema,
  llmSelectionSchema,
  type QueryExpander,
  type LlmSelection,
} from "./expansion.js";

export interface SearchOptions {
  llm?: LlmSelection;
  providers: string[];
  policy?: Partial<ExecutionPolicy>;
  signal?: AbortSignal;
}
export interface SearchClock {
  now(): number;
  monotonic(): number;
  schedule(callback: () => void, ms: number): () => void;
  random?(): number;
}
const clock: SearchClock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  schedule(callback, ms) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
  random: () => Math.random(),
};
function untilAbort<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
function delay(ms: number, signal: AbortSignal, time: SearchClock) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clear();
      reject(signal.reason);
    };
    const clear = time.schedule(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}
// Queue individual pages so initial dispatch precedes pagination and retries.
function limiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function run<T>(
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const entry = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = waiting.indexOf(entry);
          if (idx !== -1) waiting.splice(idx, 1);
          reject(signal?.reason);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        waiting.push(entry);
      });
    } else {
      active++;
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
type Run = ReturnType<typeof limiter>;
interface Runtime {
  time: SearchClock;
  signal: AbortSignal;
  deadline: number;
  run: Run;
  policy: ExecutionPolicy;
  deadlineController: AbortController;
  totalDispatched: number;
  totalCandidates: number;
  providerPageSize: number;
  maxCandidates: number;
  maxCandidatesPerProvider: number;
}

function resolveCandidatePolicy(
  policy: ExecutionPolicy,
  providerCount: number,
) {
  const providerPageSize =
    policy.providerPageSize ?? Math.min(100, Math.max(policy.maxResults, 25));
  const maxCandidates =
    policy.maxCandidates ?? Math.max(policy.maxResults * 4, 100);
  const fairShare =
    providerCount > 1
      ? Math.max(1, Math.ceil(maxCandidates / providerCount))
      : maxCandidates;
  const maxCandidatesPerProvider = Math.min(
    maxCandidates,
    policy.maxCandidatesPerProvider ?? fairShare,
  );
  return { providerPageSize, maxCandidates, maxCandidatesPerProvider };
}

async function collect(
  provider: SearchProvider,
  queries: SearchQuery[],
  runtime: Runtime,
) {
  const { time, signal, run, policy } = runtime;
  const start = time.monotonic();
  const rows: JobOpportunity[] = [];
  const errors: SearchError[] = [];
  const usage: UsageMetrics[] = [];
  const seen = new Set<string>();
  const budget = Object.hasOwn(policy.providerBudgets, provider.id)
    ? policy.providerBudgets[provider.id]!
    : policy.requestBudget;
  let queryIndex = 0;
  let cursor: string | null = null,
    attempts = 0,
    retries = 0,
    pageRetries = 0,
    retrieved = 0,
    successfulPages = 0;
  let stop: ProviderExecution["stopReason"] = "budget";
  const hasGlobalBudget = () =>
    policy.totalRequestBudget === undefined ||
    runtime.totalDispatched < policy.totalRequestBudget;
  const hasCandidateRoom = () =>
    rows.length < runtime.maxCandidatesPerProvider &&
    runtime.totalCandidates < runtime.maxCandidates;
  try {
    while (attempts < budget && hasGlobalBudget()) {
      if (!hasCandidateRoom()) {
        stop = "candidate-limit";
        break;
      }
      const issues: SearchError[] = [];
      let next: string | null = null;
      let budgetBlocked = false;
      let candidateLimitBlocked = false;
      let truncatedByCandidateLimit = false;

      const previous = rows.length;
      await run(async () => {
        if (time.monotonic() >= runtime.deadline)
          runtime.deadlineController.abort();
        signal.throwIfAborted();
        if (!hasCandidateRoom()) {
          candidateLimitBlocked = true;
          return;
        }
        if (!hasGlobalBudget()) {
          budgetBlocked = true;
          return;
        }
        const remainingProvider =
          runtime.maxCandidatesPerProvider - rows.length;
        const remainingGlobal = runtime.maxCandidates - runtime.totalCandidates;
        const pageLimit = Math.max(
          1,
          Math.min(
            runtime.providerPageSize,
            remainingProvider,
            remainingGlobal,
          ),
        );
        runtime.totalDispatched++;
        const timeout = new AbortController();
        const clear = time.schedule(() => timeout.abort(), policy.timeoutMs);
        const attemptSignal = AbortSignal.any([signal, timeout.signal]);
        attempts++;
        if (pageRetries) retries++;
        let dispatched = false;
        let recordedUsage = false;
        try {
          const response = await untilAbort(() => {
            dispatched = true;
            return provider.searchPage(queries[queryIndex]!, {
              cursor,
              limit: pageLimit,
              signal: attemptSignal,
            });
          }, attemptSignal);
          const page = pageSchema.safeParse(response);
          if (!page.success) {
            // An upstream call already ran; count the dispatched request with unknown cost.
            usage.push({ ...emptyUsage(), requests: 1 });
            recordedUsage = true;
            issues.push(diagnostic(provider.id, "invalid-response"));
            return;
          }
          usage.push(page.data.usage);
          recordedUsage = true;
          retrieved += page.data.opportunities.length;
          next = page.data.nextCursor;
          for (const item of page.data.opportunities) {
            const parsed = jobOpportunitySchema.safeParse(item);
            if (
              parsed.success &&
              parsed.data.sources.some((s) => s.provider === provider.id)
            ) {
              if (!hasCandidateRoom()) {
                truncatedByCandidateLimit = true;
                break;
              }
              if (item && typeof item === "object") {
                transferSearchableContent(item, parsed.data);
              }
              rows.push(parsed.data);
              runtime.totalCandidates++;
            } else if (!issues.length)
              issues.push(diagnostic(provider.id, "invalid-response"));
          }
          for (const issue of page.data.errors)
            issues.push(
              diagnostic(
                provider.id,
                issue.code,
                issue.retryable,
                issue.retryAfterMs,
              ),
            );
        } catch {
          // Account for an upstream request dispatched before timeout, abort, or exception.
          if (dispatched && !recordedUsage)
            usage.push({ ...emptyUsage(), requests: 1 });
          signal.throwIfAborted();
          issues.push(
            diagnostic(
              provider.id,
              timeout.signal.aborted ? "timeout" : "unavailable",
              true,
            ),
          );
        } finally {
          clear();
        }
      }, signal);
      if (candidateLimitBlocked) {
        stop = "candidate-limit";
        break;
      }
      if (budgetBlocked) {
        stop = "budget";
        break;
      }
      if (issues.length && previous === rows.length) {
        const retryable = issues.every(
          (issue) =>
            issue.retryable &&
            ["rate-limited", "unavailable", "timeout"].includes(issue.code),
        );
        if (
          retryable &&
          pageRetries < policy.retries &&
          attempts < budget &&
          hasGlobalBudget()
        ) {
          const base = 100 * 2 ** Math.min(pageRetries, 8);
          const jitter =
            policy.retryJitterRatio > 0
              ? Math.floor(
                  base *
                    policy.retryJitterRatio *
                    (time.random?.() ?? Math.random()),
                )
              : 0;
          const wait = issues.reduce(
            (ms, issue) => Math.max(ms, issue.retryAfterMs ?? 0),
            base + jitter,
          );
          if (time.monotonic() + wait >= runtime.deadline) {
            errors.push(...issues);
            stop = "deadline";
            break;
          }
          await delay(wait, signal, time);
          pageRetries++;
          continue;
        }
        // An adapter can supply an independent continuation after a failed page.
        if (
          next === null ||
          issues.some(
            (issue) =>
              issue.code === "cancelled" ||
              issue.code === "rate-limited" ||
              issue.retryAfterMs !== undefined,
          )
        ) {
          errors.push(...issues);
          stop = issues.some((issue) => issue.code === "unauthorized")
            ? "unauthorized"
            : "error";
          break;
        }
      } else {
        successfulPages++;
      }
      errors.push(...issues);
      pageRetries = 0;
      if (
        issues.some(
          (issue) =>
            issue.code === "rate-limited" || issue.retryAfterMs !== undefined,
        )
      ) {
        stop = "error";
        break;
      }
      if (truncatedByCandidateLimit) {
        stop = "candidate-limit";
        break;
      }
      if (next === null) {
        queryIndex++;
        if (queryIndex === queries.length) {
          stop = "exhausted";
          break;
        }
        if (!hasCandidateRoom()) {
          stop = "candidate-limit";
          break;
        }
        cursor = null;
        seen.clear();
        continue;
      }
      if (!hasCandidateRoom()) {
        stop = "candidate-limit";
        break;
      }
      if (!provider.capabilities.pagination || seen.has(next)) {
        errors.push(diagnostic(provider.id, "invalid-response"));
        stop = seen.has(next) ? "repeated-cursor" : "error";
        break;
      }
      seen.add(next);
      cursor = next;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    stop = runtime.deadlineController.signal.aborted ? "deadline" : "cancelled";
    errors.push(
      diagnostic(provider.id, stop === "deadline" ? "timeout" : "cancelled"),
    );
  }
  const metrics = totalUsage(usage);
  metrics.retries += retries;
  const status: ProviderExecution["status"] =
    stop === "exhausted" && !errors.length
      ? "complete"
      : attempts === 0
        ? "skipped"
        : successfulPages
          ? "partial"
          : "failed";
  const execution: ProviderExecution = {
    provider: provider.id,
    status,
    attempts,
    latencyMs: Math.max(0, time.monotonic() - start),
    retrieved,
    valid: rows.length,
    stopReason: stop,
    usage: metrics,
  };
  return { execution, rows, errors };
}

async function expandQuery(
  expander: QueryExpander,
  selection: LlmSelection,
  query: string,
  runtime: Runtime,
) {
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
    if (timeout.signal.aborted || runtime.deadlineController.signal.aborted)
      code = "timeout";
    else if (runtime.signal.aborted) code = "cancelled";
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

export class SearchEngine {
  private readonly expanders = new Map<string, QueryExpander>();
  constructor(
    private readonly registry: ProviderRegistry,
    private readonly time: SearchClock = clock,
    expanders: readonly QueryExpander[] = [],
  ) {
    for (const expander of expanders) {
      providerId.parse(expander.id);
      if (this.expanders.has(expander.id))
        throw new TypeError("Duplicate query expander");
      this.expanders.set(expander.id, expander);
    }
  }
  plan(request: SearchRequest, options: SearchOptions): SearchPlan {
    const input = searchRequestSchema.parse(request);
    const policy = executionPolicySchema.parse(options.policy ?? {});
    const llm = llmSelectionSchema.optional().parse(options.llm);
    if (llm && !this.expanders.has(llm.provider))
      throw new TypeError("Unknown query expander");
    const ids = z
      .array(providerId)
      .min(1)
      .max(EXECUTION_LIMITS.maxProviders)
      .parse(options.providers);
    const providers = [...new Set(ids)].sort().map((id) => {
      const provider = this.registry.get(id);
      return {
        id,
        queries: [
          {
            text: input.query,
            filters: supportedFilters(
              input.filters ?? {},
              provider.capabilities,
            ),
          },
        ],
      };
    });
    return {
      ...(llm && { llm }),
      referenceTime: new Date(this.time.now()).toISOString(),
      providers,
      policy,
    };
  }
  async search(
    request: SearchRequest,
    options: SearchOptions,
  ): Promise<SearchResult> {
    const input = searchRequestSchema.parse(request);
    const plan = this.plan(input, options);
    const deadline = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal;
    const candidatePolicy = resolveCandidatePolicy(
      plan.policy,
      plan.providers.length,
    );
    const runtime: Runtime = {
      policy: plan.policy,
      time: this.time,
      deadline: this.time.monotonic() + plan.policy.deadlineMs,
      signal,
      deadlineController: deadline,
      run: limiter(plan.policy.concurrency),
      totalDispatched: 0,
      totalCandidates: 0,
      ...candidatePolicy,
    };
    const clear = this.time.schedule(
      () => deadline.abort(),
      plan.policy.deadlineMs,
    );
    try {
      const expansion = plan.llm
        ? await expandQuery(
            this.expanders.get(plan.llm.provider)!,
            plan.llm,
            input.query,
            runtime,
          )
        : undefined;
      for (const provider of plan.providers) {
        const original = provider.queries[0]!;
        for (const text of expansion?.variants ?? [])
          provider.queries.push({ ...original, text });
      }
      const runs = await Promise.all(
        plan.providers.map(({ id, queries }) =>
          collect(this.registry.get(id), queries, runtime),
        ),
      );
      const providers = runs.map((run) => run.execution);
      const rows = runs.flatMap((run) => run.rows);
      const { opportunities, unique, filteredOut } = processJobs(
        rows,
        input,
        Date.parse(plan.referenceTime),
        plan.policy.maxResults,
      );
      return {
        schemaVersion: 1,
        opportunities,
        errors: [
          ...(expansion?.errors ?? []),
          ...runs.flatMap((run) => run.errors),
        ],
        metadata: {
          ...(expansion && { expansion: expansion.metadata }),
          executionId: crypto.randomUUID(),
          status: providers.every((p) => p.status === "complete")
            ? "complete"
            : providers.some(
                  (p) => p.status === "complete" || p.status === "partial",
                )
              ? "partial"
              : "failed",
          providers,
          counts: {
            retrieved: providers.reduce((sum, p) => sum + p.retrieved, 0),
            valid: rows.length,
            unique,
            filteredOut,
            returned: opportunities.length,
          },
          usage: totalUsage([
            ...providers.map((p) => p.usage),
            ...(expansion ? [expansion.metadata.usage] : []),
          ]),
        },
      };
    } finally {
      clear();
    }
  }
}
