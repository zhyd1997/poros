import type { SearchRequest } from "../request.js";
import type {
  FieldState,
  JobOpportunity,
  SearchError,
  VerificationMetadata,
} from "../result.js";
import {
  canonicalPostingUrl,
  evaluateNonTemporalFilters,
} from "../processing.js";
import {
  classifyTemporalStatus,
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  resolveJobPublicationWindow,
  type PublicationWindow,
} from "../temporal.js";
import { untilAbort } from "../engine/search-clock.js";
import type { SearchRuntimeContext } from "../engine/search-context.js";
import type {
  PublicationVerificationPolicy,
  PublicationVerificationRequest,
  PublicationVerificationResult,
  PublicationVerifier,
} from "./types.js";

export type {
  PublicationVerificationPolicy,
  PublicationVerificationRequest,
  PublicationVerificationResult,
  PublicationVerifier,
};

const MAX_VERIFICATION_REQUESTS_CAP = 10;
const DEFAULT_VERIFICATION_MAX_REQUESTS = 3;
const DEFAULT_VERIFICATION_TIMEOUT_MS = 4_000;

interface VerificationCandidate {
  job: JobOpportunity;
  url: string;
  canonicalKey: string;
}

function appendVerificationEvidence(
  job: JobOpportunity,
  evidence: NonNullable<PublicationVerificationResult["evidence"]>,
): void {
  const primarySource = job.sources[0];
  if (!primarySource) return;
  for (const ev of evidence) {
    const exists = primarySource.evidence.some(
      (existing) =>
        existing.field === ev.field && existing.excerpt === ev.excerpt,
    );
    if (!exists) {
      primarySource.evidence.push({ ...ev });
    }
  }
}

function resolveVerifiedWindow(
  publishedAt: string,
  provided?: PublicationWindow,
): PublicationWindow {
  if (provided) return provided;
  if (/T00:00:00(?:\.000)?Z$/.test(publishedAt)) {
    return (
      createDateOnlyPublicationWindow(publishedAt.slice(0, 10)) ??
      createExactPublicationWindow(publishedAt)
    );
  }
  return createExactPublicationWindow(publishedAt);
}

function resolveVerifiedState(
  verification: PublicationVerificationResult,
): FieldState {
  if (verification.publishedState) return verification.publishedState;
  if (
    verification.sourcePrecedence === "ats-metadata" ||
    verification.sourcePrecedence === "json-ld"
  ) {
    return "confirmed";
  }
  return "inferred";
}

function applyVerifiedWindowOnly(
  job: JobOpportunity,
  verification: PublicationVerificationResult,
): void {
  const win = verification.publishedWindow;
  if (!win || win.precision === "unknown") return;
  job.publishedWindow = win;
  if (!job.fieldStates) job.fieldStates = {};
  job.fieldStates.publishedAt =
    verification.publishedState ??
    (win.precision === "exact" || win.precision === "date-only"
      ? "confirmed"
      : "inferred");
}

function applyVerificationToJob(
  job: JobOpportunity,
  verification: PublicationVerificationResult,
): void {
  if (verification.listingAvailability !== undefined) {
    job.listingAvailability = verification.listingAvailability;
  }
  if (verification.evidence && verification.evidence.length > 0) {
    appendVerificationEvidence(job, verification.evidence);
  }
  if (verification.status !== "verified") return;
  if (job.fieldStates?.publishedAt === "confirmed" && job.publishedAt) return;

  if (verification.publishedAt) {
    job.publishedAt = verification.publishedAt;
    if (!job.fieldStates) job.fieldStates = {};
    job.fieldStates.publishedAt = resolveVerifiedState(verification);
    job.publishedWindow = resolveVerifiedWindow(
      verification.publishedAt,
      verification.publishedWindow,
    );
    return;
  }

  applyVerifiedWindowOnly(job, verification);
}

const UNCERTAIN_TEMPORAL_STATUSES = new Set([
  "unknown",
  "possibly-in-window",
  "inferred-in-window",
  "inferred-outside-window",
]);

function jobNeedsVerification(
  job: JobOpportunity,
  referenceMs: number,
  fromMs: number | null,
  untilMs: number | null,
): boolean {
  const hasPublished = Boolean(
    job.publishedAt ||
    (job.publishedWindow && job.publishedWindow.precision !== "unknown"),
  );
  const resolved = resolveJobPublicationWindow(
    job,
    referenceMs,
    job.fieldStates?.publishedAt ?? (hasPublished ? "confirmed" : "unknown"),
  );
  const temporalStatus = classifyTemporalStatus(
    resolved.window,
    resolved.state,
    fromMs,
    untilMs,
  );
  return UNCERTAIN_TEMPORAL_STATUSES.has(temporalStatus);
}

function selectVerificationCandidates(
  uniqueJobs: JobOpportunity[],
  filters: NonNullable<SearchRequest["filters"]>,
  referenceMs: number,
): VerificationCandidate[] {
  const fromMs = filters.publishedFrom
    ? Date.parse(filters.publishedFrom)
    : null;
  const untilMs = filters.publishedUntil
    ? Date.parse(filters.publishedUntil)
    : null;
  const candidates: VerificationCandidate[] = [];

  for (const job of uniqueJobs) {
    if (!evaluateNonTemporalFilters(job, filters)) continue;
    if (!jobNeedsVerification(job, referenceMs, fromMs, untilMs)) continue;
    const targetUrl =
      job.fieldStates?.applicationUrl === "inferred"
        ? job.sources[0]?.url
        : (job.applicationUrl ?? job.sources[0]?.url);
    if (!targetUrl) continue;
    const canonicalKey = canonicalPostingUrl(targetUrl) ?? targetUrl;
    candidates.push({ job, url: targetUrl, canonicalKey });
  }
  return candidates;
}

function classifyVerificationCatchCode(
  timeoutAborted: boolean,
  runtime: SearchRuntimeContext,
): SearchError["code"] {
  if (timeoutAborted || runtime.deadlineController.signal.aborted) {
    return "timeout";
  }
  return runtime.signal.aborted ? "cancelled" : "unavailable";
}

function verificationError(
  candidate: VerificationCandidate,
  code: SearchError["code"],
  suffix: string,
): SearchError {
  return {
    stage: "publication-verification",
    provider: candidate.job.sources[0]?.provider ?? null,
    code,
    message: "Publication verification " + suffix,
    retryable: false,
  };
}

async function runSingleVerification(params: {
  candidate: VerificationCandidate;
  verifier: PublicationVerifier;
  referenceTime: string;
  attemptTimeoutMs: number;
  runtime: SearchRuntimeContext;
}): Promise<{ outcome: PublicationVerificationResult; error?: SearchError }> {
  const { candidate, verifier, referenceTime, attemptTimeoutMs, runtime } =
    params;
  const timeoutController = new AbortController();
  const clear = runtime.time.schedule(
    () => timeoutController.abort(),
    attemptTimeoutMs,
  );
  const attemptSignal = AbortSignal.any([
    runtime.signal,
    timeoutController.signal,
  ]);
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
    if (outcome.status !== "failed") return { outcome };
    const code = outcome.errorCode ?? "unavailable";
    return {
      outcome,
      error: verificationError(candidate, code, outcome.errorCode ?? "failed"),
    };
  } catch {
    const code = classifyVerificationCatchCode(
      timeoutController.signal.aborted,
      runtime,
    );
    return {
      outcome: {
        status: "failed",
        requests: 1,
        listingAvailability: "unknown",
        errorCode: code,
      },
      error: verificationError(candidate, code, code),
    };
  } finally {
    clear();
  }
}

function checkVerificationGuard(
  runtime: SearchRuntimeContext,
  requests: number,
  maxRequests: number,
): { stopReason?: VerificationMetadata["stopReason"]; remainingMs: number } {
  if (runtime.signal.aborted) {
    return {
      stopReason: runtime.deadlineController.signal.aborted
        ? "deadline"
        : "cancelled",
      remainingMs: 0,
    };
  }
  if (requests >= maxRequests) {
    return { stopReason: "budget", remainingMs: 0 };
  }
  const remainingMs = runtime.deadline - runtime.time.monotonic();
  if (remainingMs < 150) {
    return { stopReason: "deadline", remainingMs };
  }
  return { remainingMs };
}

interface VerificationCounters {
  attempted: number;
  verified: number;
  skipped: number;
  failed: number;
  requests: number;
  deduplicatedUrls: number;
  stopReason: VerificationMetadata["stopReason"];
}

function applyVerificationOutcome(
  candidate: VerificationCandidate,
  outcome: PublicationVerificationResult,
  cache: Map<string, PublicationVerificationResult>,
  counters: VerificationCounters,
): void {
  counters.requests += Math.max(0, outcome.requests);
  cache.set(candidate.canonicalKey, outcome);
  applyVerificationToJob(candidate.job, outcome);
  if (outcome.status === "verified") counters.verified++;
  else if (outcome.status === "failed") counters.failed++;
}

export async function verifyUncertainCandidates(params: {
  uniqueJobs: JobOpportunity[];
  request: SearchRequest;
  referenceTime: string;
  verifier: PublicationVerifier;
  policy: PublicationVerificationPolicy;
  runtime: SearchRuntimeContext;
}): Promise<{ metadata: VerificationMetadata; errors: SearchError[] }> {
  const { uniqueJobs, request, referenceTime, verifier, policy, runtime } =
    params;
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
  const candidates = selectVerificationCandidates(
    uniqueJobs,
    request.filters ?? {},
    Date.parse(referenceTime),
  );
  const cache = new Map<string, PublicationVerificationResult>();
  const errors: SearchError[] = [];
  const counters: VerificationCounters = {
    attempted: 0,
    verified: 0,
    skipped: 0,
    failed: 0,
    requests: 0,
    deduplicatedUrls: 0,
    stopReason: "exhausted",
  };

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const cached = cache.get(candidate.canonicalKey);
    if (cached) {
      counters.deduplicatedUrls++;
      applyVerificationToJob(candidate.job, cached);
      if (cached.status === "verified") counters.verified++;
      continue;
    }
    const guard = checkVerificationGuard(
      runtime,
      counters.requests,
      maxRequests,
    );
    if (guard.stopReason) {
      counters.stopReason = guard.stopReason;
      counters.skipped += candidates.length - i;
      break;
    }
    counters.attempted++;
    const attemptTimeoutMs = Math.max(
      100,
      Math.min(configuredTimeoutMs, Math.floor(guard.remainingMs)),
    );
    const { outcome, error } = await runSingleVerification({
      candidate,
      verifier,
      referenceTime,
      attemptTimeoutMs,
      runtime,
    });
    applyVerificationOutcome(candidate, outcome, cache, counters);
    if (error) errors.push(error);
  }

  return { metadata: { enabled: true, ...counters }, errors };
}
