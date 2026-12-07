import { z } from "zod";
import {
  ProviderRegistry,
  supportedFilters,
  validateProviderExecutionPlan,
  type ProviderExecutionPlan,
  type ProviderExecutionUnit,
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
  type ExecutionStopReason,
  type FieldState,
  type ListingAvailability,
  type ProviderExecution,
  type ExpansionMetadata,
  type ScopeExecution,
  type SearchError,
  type JobOpportunity,
  type SearchResult,
  type UsageMetrics,
  type VerificationMetadata,
} from "./result.js";
import { diagnostic, emptyUsage, pageSchema, totalUsage } from "./page.js";
import {
  canonicalPostingUrl,
  deduplicateJobs,
  evaluateNonTemporalFilters,
  processJobs,
} from "./processing.js";
import { transferSearchableContent } from "./keywords.js";
import {
  classifyTemporalStatus,
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  resolveJobPublicationWindow,
  type PublicationWindow,
} from "./temporal.js";

import {
  distinctExpansions,
  expansionResultSchema,
  expansionUsageSchema,
  llmSelectionSchema,
  type QueryExpander,
  type LlmSelection,
} from "./expansion.js";

export interface PublicationVerificationPolicy {
  readonly enabled?: boolean;
  /** Maximum number of outbound verification requests per search execution (default 3, hard max 10). */
  readonly maxRequests?: number;
  /** Per-verification-request timeout in milliseconds (default 4000, clamped to remaining deadline). */
  readonly timeoutMs?: number;
}

export interface PublicationVerificationRequest {
  readonly url: string;
  readonly job: JobOpportunity;
  readonly referenceTime: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface PublicationVerificationResult {
  readonly status: "verified" | "unresolved" | "failed";
  readonly requests: number;
  readonly publishedAt?: string | null;
  readonly publishedWindow?: PublicationWindow;
  readonly publishedState?: FieldState;
  readonly listingAvailability?: ListingAvailability;
  readonly sourcePrecedence?:
    | "ats-metadata"
    | "json-ld"
    | "visible-date"
    | "relative-evidence";
  readonly evidence?: readonly {
    field: string;
    excerpt: string;
    status?: FieldState;
  }[];
  readonly errorCode?: SearchError["code"];
}

export interface PublicationVerifier {
  verify(
    request: PublicationVerificationRequest,
  ): Promise<PublicationVerificationResult>;
}

export interface SearchOptions {
  llm?: LlmSelection;
  providers: string[];
  policy?: Partial<ExecutionPolicy>;
  signal?: AbortSignal;
  verification?: PublicationVerificationPolicy;
  publicationVerifier?: PublicationVerifier;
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

function resolveProviderTimeoutMs(
  policy: ExecutionPolicy,
  providerId: string,
): number {
  return Object.hasOwn(policy.providerTimeouts, providerId)
    ? policy.providerTimeouts[providerId]!
    : policy.timeoutMs;
}

function minimumRetryExecutionWindowMs(providerTimeoutMs: number): number {
  return Math.min(250, Math.max(1, Math.floor(providerTimeoutMs / 4)));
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
  const providerTimeoutMs = resolveProviderTimeoutMs(policy, provider.id);
  const hasCustomTimeout = Object.hasOwn(policy.providerTimeouts, provider.id);
  const minRetryWindowMs = minimumRetryExecutionWindowMs(providerTimeoutMs);
  let queryIndex = 0;
  let cursor: string | null = null,
    attempts = 0,
    retries = 0,
    pageRetries = 0,
    retrieved = 0,
    successfulPages = 0,
    timedOutAttempts = 0;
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
        const remainingDeadlineMs = runtime.deadline - time.monotonic();
        if (remainingDeadlineMs <= 0) runtime.deadlineController.abort();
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
        const attemptTimeoutMs = Math.max(
          1,
          Math.min(providerTimeoutMs, Math.floor(remainingDeadlineMs)),
        );
        const timeout = new AbortController();
        const clear = time.schedule(() => timeout.abort(), attemptTimeoutMs);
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
              timeoutMs: attemptTimeoutMs,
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
          for (const issue of page.data.errors) {
            if (issue.code === "timeout") timedOutAttempts++;
            issues.push(
              diagnostic(
                provider.id,
                issue.code,
                issue.retryable,
                issue.retryAfterMs,
              ),
            );
          }
        } catch {
          // Account for an upstream request dispatched before timeout, abort, or exception.
          if (dispatched && !recordedUsage)
            usage.push({ ...emptyUsage(), requests: 1 });
          signal.throwIfAborted();
          if (timeout.signal.aborted) timedOutAttempts++;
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
          if (time.monotonic() + wait + minRetryWindowMs > runtime.deadline) {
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
            : issues.every((issue) => issue.code === "timeout")
              ? "timeout"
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
    ...(hasCustomTimeout || timedOutAttempts > 0
      ? { timeoutMs: providerTimeoutMs }
      : {}),
    ...(timedOutAttempts > 0 ? { timedOutAttempts } : {}),
  };
  return { execution, rows, errors };
}

interface UnitState {
  unit: ProviderExecutionUnit;
  cursor: string | null;
  seenCursors: Set<string>;
  attempts: number;
  pageRetries: number;
  retrieved: number;
  valid: number;
  successfulPages: number;
  done: boolean;
  status: "pending" | "complete" | "partial" | "skipped" | "failed";
  stopReason: ExecutionStopReason;
  errorCodes: SearchError["code"][];
  pendingIssues: SearchError[];
  readyAt: number;
}

const STOP_REASON_PRIORITY: readonly ExecutionStopReason[] = [
  "cancelled",
  "deadline",
  "unauthorized",
  "timeout",
  "error",
  "repeated-cursor",
  "candidate-limit",
  "budget",
  "exhausted",
];

function dominantStopReason(
  reasons: readonly ExecutionStopReason[],
): ExecutionStopReason {
  for (const candidate of STOP_REASON_PRIORITY) {
    if (reasons.includes(candidate)) return candidate;
  }
  return "exhausted";
}

function enqueueFairly(queue: UnitState[], state: UnitState) {
  const unitPriority = state.unit.priority ?? 0;
  let insertAt = queue.length;
  for (let i = 0; i < queue.length; i++) {
    const candidatePriority = queue[i]!.unit.priority ?? 0;
    if (candidatePriority > unitPriority) {
      insertAt = i;
      break;
    }
  }
  queue.splice(insertAt, 0, state);
}

function computeRetryWait(
  pageRetries: number,
  issues: readonly SearchError[],
  policy: ExecutionPolicy,
  time: SearchClock,
): number {
  const base = 100 * 2 ** Math.min(pageRetries, 8);
  const jitter =
    policy.retryJitterRatio > 0
      ? Math.floor(
          base * policy.retryJitterRatio * (time.random?.() ?? Math.random()),
        )
      : 0;
  return issues.reduce(
    (ms, issue) => Math.max(ms, issue.retryAfterMs ?? 0),
    base + jitter,
  );
}

async function collectPlanned(
  provider: SearchProvider,
  executionPlan: ProviderExecutionPlan,
  runtime: Runtime,
) {
  const { time, signal, run, policy } = runtime;
  const start = time.monotonic();
  const rows: JobOpportunity[] = [];
  const errors: SearchError[] = [];
  const usage: UsageMetrics[] = [];
  const budget = Object.hasOwn(policy.providerBudgets, provider.id)
    ? policy.providerBudgets[provider.id]!
    : policy.requestBudget;
  const providerTimeoutMs = resolveProviderTimeoutMs(policy, provider.id);
  const hasCustomTimeout = Object.hasOwn(policy.providerTimeouts, provider.id);
  const minRetryWindowMs = minimumRetryExecutionWindowMs(providerTimeoutMs);

  const orderedUnits = executionPlan.units
    .map((unit, index) => ({ unit, index }))
    .sort(
      (a, b) =>
        (a.unit.priority ?? 0) - (b.unit.priority ?? 0) || a.index - b.index,
    )
    .map((entry) => entry.unit);

  const unitStates: UnitState[] = orderedUnits.map((unit) => ({
    unit,
    cursor: null,
    seenCursors: new Set<string>(),
    attempts: 0,
    pageRetries: 0,
    retrieved: 0,
    valid: 0,
    successfulPages: 0,
    done: false,
    status: "pending",
    stopReason: "budget",
    errorCodes: [],
    pendingIssues: [],
    readyAt: 0,
  }));

  const distinctUnitGroups = new Set(
    orderedUnits
      .map((unit) => unit.group)
      .filter((group): group is string => group !== undefined),
  );
  const hasMultipleScopes = distinctUnitGroups.size > 1;
  const queue: UnitState[] = [...unitStates];

  let attempts = 0;
  let retries = 0;
  let retrieved = 0;
  let successfulPages = 0;
  let timedOutAttempts = 0;
  let providerBackoffUntil = 0;
  let providerTerminalStop: ExecutionStopReason | undefined;
  let activeScope: string | undefined;

  const hasGlobalBudget = () =>
    policy.totalRequestBudget === undefined ||
    runtime.totalDispatched < policy.totalRequestBudget;
  const hasCandidateRoom = () =>
    rows.length < runtime.maxCandidatesPerProvider &&
    runtime.totalCandidates < runtime.maxCandidates;
  const recordIssues = (state: UnitState, list: readonly SearchError[]) => {
    for (const issue of list) {
      errors.push(issue);
      if (!state.errorCodes.includes(issue.code)) {
        state.errorCodes.push(issue.code);
      }
    }
  };

  try {
    while (queue.length > 0 && attempts < budget && hasGlobalBudget()) {
      if (!hasCandidateRoom()) {
        providerTerminalStop = "candidate-limit";
        break;
      }
      const state = queue.shift()!;
      activeScope = state.unit.group;

      const waitUntil = Math.max(state.readyAt, providerBackoffUntil);
      const now = time.monotonic();
      if (waitUntil > now) {
        if (waitUntil >= runtime.deadline) {
          recordIssues(state, state.pendingIssues);
          state.pendingIssues = [];
          state.done = true;
          state.stopReason = "deadline";
          state.status = state.successfulPages > 0 ? "partial" : "failed";
          if (providerBackoffUntil >= runtime.deadline) {
            providerTerminalStop = "deadline";
            break;
          }
          continue;
        }
        await delay(waitUntil - now, signal, time);
      }

      const issues: SearchError[] = [];
      let next: string | null = null;
      let budgetBlocked = false;
      let candidateLimitBlocked = false;
      let truncatedByProviderCap = false;
      let truncatedByScopeCap = false;
      let scopeCap = runtime.maxCandidatesPerProvider;

      const previous = rows.length;
      await run(async () => {
        const remainingDeadlineMs = runtime.deadline - time.monotonic();
        if (remainingDeadlineMs <= 0) runtime.deadlineController.abort();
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
        const available = Math.min(remainingProvider, remainingGlobal);
        if (hasMultipleScopes) {
          const currentPriority = state.unit.priority ?? 0;
          const remainingScopesInTier = new Set<string>();
          if (state.unit.group) remainingScopesInTier.add(state.unit.group);
          for (const queued of queue) {
            if (
              (queued.unit.priority ?? 0) === currentPriority &&
              queued.unit.group
            ) {
              remainingScopesInTier.add(queued.unit.group);
            }
          }
          const remainingProviderBudget = Math.max(1, budget - attempts);
          const remainingGlobalBudget =
            policy.totalRequestBudget === undefined
              ? remainingProviderBudget
              : Math.max(
                  1,
                  policy.totalRequestBudget - runtime.totalDispatched,
                );
          const remainingDispatchCapacity = Math.min(
            remainingProviderBudget,
            remainingGlobalBudget,
          );
          const effectiveRemainingScopes = Math.max(
            1,
            Math.min(remainingScopesInTier.size, remainingDispatchCapacity),
          );
          scopeCap = Math.max(
            1,
            Math.ceil(available / effectiveRemainingScopes),
          );
        } else {
          scopeCap = available;
        }
        const pageLimit = Math.max(
          1,
          Math.min(runtime.providerPageSize, scopeCap, available),
        );
        runtime.totalDispatched++;
        const attemptTimeoutMs = Math.max(
          1,
          Math.min(providerTimeoutMs, Math.floor(remainingDeadlineMs)),
        );
        const timeout = new AbortController();
        const clear = time.schedule(() => timeout.abort(), attemptTimeoutMs);
        const attemptSignal = AbortSignal.any([signal, timeout.signal]);
        attempts++;
        state.attempts++;
        if (state.pageRetries) retries++;
        let dispatched = false;
        let recordedUsage = false;
        let unitAcceptedThisAttempt = 0;
        try {
          const response = await untilAbort(() => {
            dispatched = true;
            return provider.searchPage(state.unit.query, {
              cursor: state.cursor,
              limit: pageLimit,
              signal: attemptSignal,
              timeoutMs: attemptTimeoutMs,
              unit: {
                id: state.unit.id,
                ...(state.unit.group !== undefined
                  ? { group: state.unit.group }
                  : {}),
                ...(state.unit.metadata !== undefined
                  ? { metadata: state.unit.metadata }
                  : {}),
              },
            });
          }, attemptSignal);
          const page = pageSchema.safeParse(response);
          if (!page.success) {
            usage.push({ ...emptyUsage(), requests: 1 });
            recordedUsage = true;
            issues.push(
              diagnostic(
                provider.id,
                "invalid-response",
                false,
                undefined,
                state.unit.group,
              ),
            );
            return;
          }
          usage.push(page.data.usage);
          recordedUsage = true;
          retrieved += page.data.opportunities.length;
          state.retrieved += page.data.opportunities.length;
          next = page.data.nextCursor;
          for (const item of page.data.opportunities) {
            const parsed = jobOpportunitySchema.safeParse(item);
            if (
              parsed.success &&
              parsed.data.sources.some((s) => s.provider === provider.id)
            ) {
              if (!hasCandidateRoom()) {
                truncatedByProviderCap = true;
                break;
              }
              if (unitAcceptedThisAttempt >= scopeCap) {
                truncatedByScopeCap = true;
                break;
              }
              if (item && typeof item === "object") {
                transferSearchableContent(item, parsed.data);
              }
              rows.push(parsed.data);
              runtime.totalCandidates++;
              state.valid++;
              unitAcceptedThisAttempt++;
            } else if (!issues.length) {
              issues.push(
                diagnostic(
                  provider.id,
                  "invalid-response",
                  false,
                  undefined,
                  state.unit.group,
                ),
              );
            }
          }
          for (const issue of page.data.errors) {
            if (issue.code === "timeout") timedOutAttempts++;
            issues.push(
              diagnostic(
                provider.id,
                issue.code,
                issue.retryable,
                issue.retryAfterMs,
                state.unit.group,
              ),
            );
          }
        } catch {
          if (dispatched && !recordedUsage)
            usage.push({ ...emptyUsage(), requests: 1 });
          signal.throwIfAborted();
          if (timeout.signal.aborted) timedOutAttempts++;
          issues.push(
            diagnostic(
              provider.id,
              timeout.signal.aborted ? "timeout" : "unavailable",
              true,
              undefined,
              state.unit.group,
            ),
          );
        } finally {
          clear();
        }
      }, signal);

      if (candidateLimitBlocked) {
        queue.unshift(state);
        providerTerminalStop = "candidate-limit";
        break;
      }
      if (budgetBlocked) {
        queue.unshift(state);
        providerTerminalStop = "budget";
        break;
      }

      if (issues.length && previous === rows.length) {
        if (issues.some((issue) => issue.code === "unauthorized")) {
          recordIssues(state, issues);
          state.pendingIssues = [];
          state.done = true;
          state.stopReason = "unauthorized";
          state.status = state.successfulPages > 0 ? "partial" : "failed";
          providerTerminalStop = "unauthorized";
          break;
        }
        if (issues.some((issue) => issue.code === "cancelled")) {
          recordIssues(state, issues);
          state.pendingIssues = [];
          state.done = true;
          state.stopReason = "cancelled";
          state.status = state.successfulPages > 0 ? "partial" : "failed";
          providerTerminalStop = "cancelled";
          break;
        }
        const isRateLimited = issues.some(
          (issue) =>
            issue.code === "rate-limited" || issue.retryAfterMs !== undefined,
        );
        const retryable = issues.every(
          (issue) =>
            issue.retryable &&
            ["rate-limited", "unavailable", "timeout"].includes(issue.code),
        );
        if (
          retryable &&
          state.pageRetries < policy.retries &&
          attempts < budget &&
          hasGlobalBudget()
        ) {
          const wait = computeRetryWait(
            state.pageRetries,
            issues,
            policy,
            time,
          );
          const readyAt = time.monotonic() + wait;
          if (readyAt + minRetryWindowMs > runtime.deadline) {
            recordIssues(state, issues);
            state.pendingIssues = [];
            state.done = true;
            state.stopReason = "deadline";
            state.status = state.successfulPages > 0 ? "partial" : "failed";
            if (isRateLimited) {
              providerTerminalStop = "deadline";
              break;
            }
            continue;
          }
          state.readyAt = readyAt;
          if (isRateLimited) {
            providerBackoffUntil = Math.max(providerBackoffUntil, readyAt);
          }
          state.pageRetries++;
          state.pendingIssues = issues;
          if (isRateLimited) {
            queue.unshift(state);
          } else {
            enqueueFairly(queue, state);
          }
          continue;
        }
        if (isRateLimited) {
          // Non-retryable quota exhaustion (e.g. HTTP 402) or exhausted 429 retries:
          // stop dispatching further units for this provider.
          recordIssues(state, issues);
          state.pendingIssues = [];
          state.done = true;
          state.stopReason = "error";
          state.status = state.successfulPages > 0 ? "partial" : "failed";
          providerTerminalStop = "error";
          break;
        }
        if (next === null) {
          recordIssues(state, issues);
          state.pendingIssues = [];
          state.done = true;
          state.stopReason = issues.every((issue) => issue.code === "timeout")
            ? "timeout"
            : "error";
          state.status = state.successfulPages > 0 ? "partial" : "failed";
          continue;
        }
      } else {
        successfulPages++;
        state.successfulPages++;
        state.pendingIssues = [];
      }

      recordIssues(state, issues);
      state.pageRetries = 0;

      if (
        issues.some(
          (issue) =>
            issue.code === "rate-limited" || issue.retryAfterMs !== undefined,
        )
      ) {
        state.done = true;
        state.stopReason = "error";
        state.status = "partial";
        providerTerminalStop = "error";
        break;
      }
      if (truncatedByProviderCap) {
        state.done = true;
        state.stopReason = "candidate-limit";
        state.status = "partial";
        providerTerminalStop = "candidate-limit";
        break;
      }
      if (truncatedByScopeCap) {
        state.done = true;
        state.stopReason = "candidate-limit";
        state.status = "partial";
        continue;
      }
      if (next === null) {
        state.done = true;
        state.stopReason = "exhausted";
        state.status = state.errorCodes.length ? "partial" : "complete";
        continue;
      }
      if (!hasCandidateRoom()) {
        state.done = true;
        state.stopReason = "candidate-limit";
        state.status = "partial";
        providerTerminalStop = "candidate-limit";
        break;
      }
      if (!provider.capabilities.pagination || state.seenCursors.has(next)) {
        const invalidIssue = diagnostic(
          provider.id,
          "invalid-response",
          false,
          undefined,
          state.unit.group,
        );
        recordIssues(state, [invalidIssue]);
        state.done = true;
        state.stopReason = state.seenCursors.has(next)
          ? "repeated-cursor"
          : "error";
        state.status = "partial";
        continue;
      }
      state.seenCursors.add(next);
      state.cursor = next;
      enqueueFairly(queue, state);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    const abortStop: ExecutionStopReason = runtime.deadlineController.signal
      .aborted
      ? "deadline"
      : "cancelled";
    providerTerminalStop = abortStop;
    errors.push(
      diagnostic(
        provider.id,
        abortStop === "deadline" ? "timeout" : "cancelled",
        false,
        undefined,
        activeScope,
      ),
    );
  }

  for (const state of unitStates) {
    if (state.done) continue;
    if (state.pendingIssues.length > 0) {
      recordIssues(state, state.pendingIssues);
      state.pendingIssues = [];
    }
    const fallbackReason: ExecutionStopReason =
      providerTerminalStop ??
      (!hasCandidateRoom() ? "candidate-limit" : "budget");
    if (state.attempts === 0) {
      state.status = "skipped";
      state.stopReason = fallbackReason;
    } else if (state.successfulPages > 0) {
      state.status = "partial";
      state.stopReason = fallbackReason;
    } else {
      state.status = "failed";
      state.stopReason =
        providerTerminalStop ??
        (state.errorCodes.includes("unauthorized")
          ? "unauthorized"
          : state.errorCodes.length > 0
            ? "error"
            : fallbackReason);
    }
    state.done = true;
  }

  const metrics = totalUsage(usage);
  metrics.retries += retries;

  const executedUnits = unitStates.filter((u) => u.attempts > 0).length;
  const skippedUnits = unitStates.length - executedUnits;

  let scopes: ScopeExecution[] | undefined;
  if (distinctUnitGroups.size > 0) {
    const scopeOrder: string[] = [];
    for (const group of executionPlan.groups ?? []) {
      if (distinctUnitGroups.has(group) && !scopeOrder.includes(group)) {
        scopeOrder.push(group);
      }
    }
    for (const unit of orderedUnits) {
      if (unit.group && !scopeOrder.includes(unit.group)) {
        scopeOrder.push(unit.group);
      }
    }
    scopes = scopeOrder.map((scope) => {
      const members = unitStates.filter((u) => u.unit.group === scope);
      const scopeExecuted = members.filter((u) => u.attempts > 0).length;
      const scopeAttempts = members.reduce((sum, u) => sum + u.attempts, 0);
      const scopeRetrieved = members.reduce((sum, u) => sum + u.retrieved, 0);
      const scopeValid = members.reduce((sum, u) => sum + u.valid, 0);
      const scopeSuccessful = members.reduce(
        (sum, u) => sum + u.successfulPages,
        0,
      );
      const scopeErrorCodes = [
        ...new Set(members.flatMap((u) => u.errorCodes)),
      ];
      const scopeStop = dominantStopReason(members.map((u) => u.stopReason));
      const scopeStatus: ScopeExecution["status"] =
        scopeExecuted === 0
          ? "skipped"
          : members.every((u) => u.status === "complete")
            ? "complete"
            : scopeSuccessful > 0
              ? "partial"
              : "failed";
      return {
        scope,
        status: scopeStatus,
        plannedUnits: members.length,
        executedUnits: scopeExecuted,
        attempts: scopeAttempts,
        retrieved: scopeRetrieved,
        valid: scopeValid,
        stopReason: scopeStop,
        ...(scopeErrorCodes.length > 0 ? { errorCodes: scopeErrorCodes } : {}),
      };
    });
  }

  const stop =
    providerTerminalStop ??
    dominantStopReason(unitStates.map((u) => u.stopReason));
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
    ...(hasCustomTimeout || timedOutAttempts > 0
      ? { timeoutMs: providerTimeoutMs }
      : {}),
    ...(timedOutAttempts > 0 ? { timedOutAttempts } : {}),
    ...(executionPlan.strategy !== undefined
      ? { strategy: executionPlan.strategy }
      : {}),
    plannedUnits: unitStates.length,
    executedUnits,
    skippedUnits,
    ...(executionPlan.groups !== undefined
      ? { configuredScopes: [...executionPlan.groups] }
      : {}),
    ...(scopes !== undefined ? { scopes } : {}),
  };
  return { execution, rows, errors };
}

function capTotalPlannedUnits(
  entries: { id: string; executionPlan?: ProviderExecutionPlan }[],
  maxTotal: number,
) {
  let total = entries.reduce(
    (sum, entry) => sum + (entry.executionPlan?.units.length ?? 1),
    0,
  );
  while (total > maxTotal) {
    let maxPriority = -1;
    let targetEntryIndex = -1;
    let targetUnitIndex = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      const units = entries[i]!.executionPlan?.units;
      if (!units || units.length <= 1) continue;
      for (let j = units.length - 1; j >= 0; j--) {
        const priority = units[j]!.priority ?? 0;
        if (priority > maxPriority) {
          maxPriority = priority;
          targetEntryIndex = i;
          targetUnitIndex = j;
        }
      }
    }
    if (targetEntryIndex === -1 || targetUnitIndex === -1) break;
    entries[targetEntryIndex]!.executionPlan!.units.splice(targetUnitIndex, 1);
    total--;
  }
}

const MAX_VERIFICATION_REQUESTS_CAP = 10;
const DEFAULT_VERIFICATION_MAX_REQUESTS = 3;
const DEFAULT_VERIFICATION_TIMEOUT_MS = 4_000;

function applyVerificationToJob(
  job: JobOpportunity,
  verification: PublicationVerificationResult,
): void {
  if (verification.listingAvailability !== undefined) {
    job.listingAvailability = verification.listingAvailability;
  }
  if (verification.evidence && verification.evidence.length > 0) {
    const primarySource = job.sources[0];
    if (primarySource) {
      for (const ev of verification.evidence) {
        if (
          !primarySource.evidence.some(
            (existing) =>
              existing.field === ev.field && existing.excerpt === ev.excerpt,
          )
        ) {
          primarySource.evidence.push({ ...ev });
        }
      }
    }
  }
  if (verification.status !== "verified") return;

  const currentState = job.fieldStates?.publishedAt;
  if (currentState === "confirmed" && job.publishedAt) {
    return;
  }

  if (verification.publishedAt) {
    job.publishedAt = verification.publishedAt;
    const nextState: FieldState =
      verification.publishedState ??
      (verification.sourcePrecedence === "ats-metadata" ||
      verification.sourcePrecedence === "json-ld"
        ? "confirmed"
        : "inferred");
    if (!job.fieldStates) job.fieldStates = {};
    job.fieldStates.publishedAt = nextState;
    if (verification.publishedWindow) {
      job.publishedWindow = verification.publishedWindow;
    } else if (/T00:00:00(?:\.000)?Z$/.test(verification.publishedAt)) {
      const dateWin = createDateOnlyPublicationWindow(
        verification.publishedAt.slice(0, 10),
      );
      job.publishedWindow =
        dateWin ?? createExactPublicationWindow(verification.publishedAt);
    } else {
      job.publishedWindow = createExactPublicationWindow(
        verification.publishedAt,
      );
    }
  } else if (
    verification.publishedWindow &&
    verification.publishedWindow.precision !== "unknown"
  ) {
    job.publishedWindow = verification.publishedWindow;
    if (!job.fieldStates) job.fieldStates = {};
    job.fieldStates.publishedAt =
      verification.publishedState ??
      (verification.publishedWindow.precision === "exact" ||
      verification.publishedWindow.precision === "date-only"
        ? "confirmed"
        : "inferred");
  }
}

async function verifyUncertainCandidates(params: {
  uniqueJobs: JobOpportunity[];
  request: SearchRequest;
  referenceTime: string;
  verifier: PublicationVerifier;
  policy: PublicationVerificationPolicy;
  runtime: Runtime;
}): Promise<{ metadata: VerificationMetadata; errors: SearchError[] }> {
  const { uniqueJobs, request, referenceTime, verifier, policy, runtime } =
    params;
  const referenceMs = Date.parse(referenceTime);
  const filters = request.filters ?? {};
  const fromMs = filters.publishedFrom
    ? Date.parse(filters.publishedFrom)
    : null;
  const untilMs = filters.publishedUntil
    ? Date.parse(filters.publishedUntil)
    : null;

  const maxRequests = Math.max(
    1,
    Math.min(
      MAX_VERIFICATION_REQUESTS_CAP,
      policy.maxRequests ?? DEFAULT_VERIFICATION_MAX_REQUESTS,
    ),
  );
  const configuredTimeoutMs = Math.max(
    200,
    Math.min(
      runtime.policy.timeoutMs,
      policy.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS,
    ),
  );

  // Select relevant candidates passing non-temporal filters whose publication date is uncertain.
  const candidates: {
    job: JobOpportunity;
    url: string;
    canonicalKey: string;
  }[] = [];
  for (const job of uniqueJobs) {
    if (!evaluateNonTemporalFilters(job, filters)) continue;
    const resolved = resolveJobPublicationWindow(
      job,
      referenceMs,
      job.fieldStates?.publishedAt ??
        (job.publishedAt ||
        (job.publishedWindow && job.publishedWindow.precision !== "unknown")
          ? "confirmed"
          : "unknown"),
    );
    const temporalStatus = classifyTemporalStatus(
      resolved.window,
      resolved.state,
      fromMs,
      untilMs,
    );
    const needsVerification =
      temporalStatus === "unknown" ||
      temporalStatus === "possibly-in-window" ||
      temporalStatus === "inferred-in-window" ||
      temporalStatus === "inferred-outside-window";
    if (!needsVerification) continue;
    const targetUrl = job.applicationUrl ?? job.sources[0]?.url;
    if (!targetUrl) continue;
    const canonicalKey = canonicalPostingUrl(targetUrl) ?? targetUrl;
    candidates.push({ job, url: targetUrl, canonicalKey });
  }

  const cache = new Map<string, PublicationVerificationResult>();
  const errors: SearchError[] = [];
  let attempted = 0;
  let verified = 0;
  let skipped = 0;
  let failed = 0;
  let requests = 0;
  let deduplicatedUrls = 0;
  let stopReason: VerificationMetadata["stopReason"] = "exhausted";

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const cached = cache.get(candidate.canonicalKey);
    if (cached) {
      deduplicatedUrls++;
      applyVerificationToJob(candidate.job, cached);
      if (cached.status === "verified") verified++;
      continue;
    }

    if (runtime.signal.aborted) {
      stopReason = runtime.deadlineController.signal.aborted
        ? "deadline"
        : "cancelled";
      skipped += candidates.length - i;
      break;
    }
    if (requests >= maxRequests) {
      stopReason = "budget";
      skipped += candidates.length - i;
      break;
    }
    const remainingMs = runtime.deadline - runtime.time.monotonic();
    if (remainingMs < 150) {
      stopReason = "deadline";
      skipped += candidates.length - i;
      break;
    }

    const attemptTimeoutMs = Math.max(
      100,
      Math.min(configuredTimeoutMs, Math.floor(remainingMs)),
    );
    const timeoutController = new AbortController();
    const clear = runtime.time.schedule(
      () => timeoutController.abort(),
      attemptTimeoutMs,
    );
    const attemptSignal = AbortSignal.any([
      runtime.signal,
      timeoutController.signal,
    ]);
    attempted++;
    try {
      const outcome = await untilAbort(
        () =>
          verifier.verify({
            url: candidate.url,
            job: candidate.job,
            referenceTime,
            timeoutMs: attemptTimeoutMs,
            signal: attemptSignal,
          }),
        attemptSignal,
      );
      requests += Math.max(0, outcome.requests);
      cache.set(candidate.canonicalKey, outcome);
      applyVerificationToJob(candidate.job, outcome);
      if (outcome.status === "verified") {
        verified++;
      } else if (outcome.status === "failed") {
        failed++;
        errors.push({
          stage: "publication-verification",
          provider: candidate.job.sources[0]?.provider ?? null,
          code: outcome.errorCode ?? "unavailable",
          message:
            "Publication verification " + (outcome.errorCode ?? "failed"),
          retryable: false,
        });
      }
    } catch {
      requests += 1;
      failed++;
      const code: SearchError["code"] = timeoutController.signal.aborted
        ? "timeout"
        : runtime.deadlineController.signal.aborted
          ? "timeout"
          : runtime.signal.aborted
            ? "cancelled"
            : "unavailable";
      const failOutcome: PublicationVerificationResult = {
        status: "failed",
        requests: 1,
        listingAvailability: "unknown",
        errorCode: code,
      };
      cache.set(candidate.canonicalKey, failOutcome);
      applyVerificationToJob(candidate.job, failOutcome);
      errors.push({
        stage: "publication-verification",
        provider: candidate.job.sources[0]?.provider ?? null,
        code,
        message: "Publication verification " + code,
        retryable: false,
      });
    } finally {
      clear();
    }
  }

  return {
    metadata: {
      enabled: true,
      attempted,
      verified,
      skipped,
      failed,
      requests,
      deduplicatedUrls,
      stopReason,
    },
    errors,
  };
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
    let totalPlannedUnits = 0;
    const providers = [...new Set(ids)].sort().map((id) => {
      const provider = this.registry.get(id);
      const baseQuery: SearchQuery = {
        text: input.query,
        filters: supportedFilters(input.filters ?? {}, provider.capabilities),
      };
      if (!provider.planExecution) {
        totalPlannedUnits += 1;
        return {
          id,
          queries: [baseQuery],
        };
      }
      const executionPlan = validateProviderExecutionPlan(
        provider.planExecution({
          queries: [baseQuery],
          maxUnits: EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
        }),
        EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
      );
      totalPlannedUnits += executionPlan.units.length;
      return {
        id,
        queries: [baseQuery],
        ...(executionPlan.strategy !== undefined
          ? { strategy: executionPlan.strategy }
          : {}),
        ...(executionPlan.groups !== undefined
          ? { configuredScopes: [...executionPlan.groups] }
          : {}),
        units: executionPlan.units,
      };
    });
    if (totalPlannedUnits > EXECUTION_LIMITS.maxTotalPlannedUnits) {
      throw new TypeError("Total planned execution units exceed limit");
    }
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
      const executionEntries = plan.providers.map((providerPlan) => {
        const provider = this.registry.get(providerPlan.id);
        const original = providerPlan.queries[0]!;
        for (const text of expansion?.variants ?? [])
          providerPlan.queries.push({ ...original, text });
        if (!provider.planExecution) {
          return {
            id: providerPlan.id,
            provider,
            queries: providerPlan.queries,
          };
        }
        const executionPlan = validateProviderExecutionPlan(
          provider.planExecution({
            queries: providerPlan.queries,
            maxUnits: EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
          }),
          EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
        );
        return {
          id: providerPlan.id,
          provider,
          queries: providerPlan.queries,
          executionPlan,
        };
      });
      capTotalPlannedUnits(
        executionEntries,
        EXECUTION_LIMITS.maxTotalPlannedUnits,
      );
      const runs = await Promise.all(
        executionEntries.map(({ provider, queries, executionPlan }) =>
          executionPlan
            ? collectPlanned(provider, executionPlan, runtime)
            : collect(provider, queries, runtime),
        ),
      );
      const providers = runs.map((run) => run.execution);
      const rows = runs.flatMap((run) => run.rows);
      const referenceMs = Date.parse(plan.referenceTime);
      const uniqueJobs = deduplicateJobs(rows, referenceMs);
      const verification =
        options.verification?.enabled === true && options.publicationVerifier
          ? await verifyUncertainCandidates({
              uniqueJobs,
              request: input,
              referenceTime: plan.referenceTime,
              verifier: options.publicationVerifier,
              policy: options.verification,
              runtime,
            })
          : undefined;
      const { opportunities, unique, totalMatched, filteredOut } = processJobs(
        uniqueJobs,
        input,
        referenceMs,
        plan.policy.maxResults,
        { alreadyDeduplicated: true },
      );
      const resultLimit =
        totalMatched > opportunities.length
          ? {
              limited: true as const,
              reason: "max-results" as const,
              maxResults: plan.policy.maxResults,
              totalMatched,
              returnedCount: opportunities.length,
              omittedCount: totalMatched - opportunities.length,
            }
          : undefined;
      return {
        schemaVersion: 1,
        opportunities,
        errors: [
          ...(expansion?.errors ?? []),
          ...runs.flatMap((run) => run.errors),
          ...(verification?.errors ?? []),
        ],
        metadata: {
          ...(expansion && { expansion: expansion.metadata }),
          ...(verification && { verification: verification.metadata }),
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
          ...(resultLimit ? { resultLimit } : {}),
        },
      };
    } finally {
      clear();
    }
  }
}
