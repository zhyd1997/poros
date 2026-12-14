import type { ExecutionPolicy, SearchPlan } from "../request.js";
import type { LlmSelection } from "../expansion.js";
import {
  createConcurrencyLimiter,
  type ConcurrencyRun,
} from "../scheduler/concurrency-limiter.js";
import type {
  PublicationVerificationPolicy,
  PublicationVerifier,
} from "../verification/publication.js";
import type { SearchClock } from "./search-clock.js";

export interface SearchOptions {
  llm?: LlmSelection;
  providers: string[];
  policy?: Partial<ExecutionPolicy>;
  signal?: AbortSignal;
  verification?: PublicationVerificationPolicy;
  publicationVerifier?: PublicationVerifier;
}

export interface SearchRuntimeContext {
  time: SearchClock;
  signal: AbortSignal;
  deadline: number;
  run: ConcurrencyRun;
  policy: ExecutionPolicy;
  deadlineController: AbortController;
  totalDispatched: number;
  totalCandidates: number;
  providerPageSize: number;
  maxCandidates: number;
  maxCandidatesPerProvider: number;
}

export function resolveCandidatePolicy(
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

export function resolveProviderTimeoutMs(
  policy: ExecutionPolicy,
  providerId: string,
): number {
  return Object.hasOwn(policy.providerTimeouts, providerId)
    ? policy.providerTimeouts[providerId]!
    : policy.timeoutMs;
}

export function resolveProviderBudget(
  policy: ExecutionPolicy,
  providerId: string,
): number {
  return Object.hasOwn(policy.providerBudgets, providerId)
    ? policy.providerBudgets[providerId]!
    : policy.requestBudget;
}

export function minimumRetryExecutionWindowMs(
  providerTimeoutMs: number,
): number {
  return Math.min(250, Math.max(1, Math.floor(providerTimeoutMs / 4)));
}

export function hasGlobalBudget(runtime: SearchRuntimeContext): boolean {
  return (
    runtime.policy.totalRequestBudget === undefined ||
    runtime.totalDispatched < runtime.policy.totalRequestBudget
  );
}

export function hasCandidateRoom(
  runtime: SearchRuntimeContext,
  providerRowCount: number,
): boolean {
  return (
    providerRowCount < runtime.maxCandidatesPerProvider &&
    runtime.totalCandidates < runtime.maxCandidates
  );
}

export function createSearchContext(
  plan: SearchPlan,
  options: SearchOptions,
  time: SearchClock,
): { runtime: SearchRuntimeContext; clearDeadline: () => void } {
  const deadlineController = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadlineController.signal])
    : deadlineController.signal;
  const candidatePolicy = resolveCandidatePolicy(
    plan.policy,
    plan.providers.length,
  );
  const runtime: SearchRuntimeContext = {
    policy: plan.policy,
    time,
    deadline: time.monotonic() + plan.policy.deadlineMs,
    signal,
    deadlineController,
    run: createConcurrencyLimiter(plan.policy.concurrency),
    totalDispatched: 0,
    totalCandidates: 0,
    ...candidatePolicy,
  };
  const clearDeadline = time.schedule(
    () => deadlineController.abort(),
    plan.policy.deadlineMs,
  );
  return { runtime, clearDeadline };
}
