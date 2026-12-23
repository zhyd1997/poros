import type { ProviderExecutionUnit, SearchProvider } from "../provider.js";
import type { SearchQuery } from "../request.js";
import {
  jobOpportunitySchema,
  type JobOpportunity,
  type SearchError,
  type UsageMetrics,
} from "../result.js";
import { diagnostic, emptyUsage, pageSchema } from "../page.js";
import { transferSearchableContent } from "../keywords.js";
import { untilAbort } from "../engine/search-clock.js";
import {
  hasCandidateRoom,
  hasGlobalBudget,
  type SearchRuntimeContext,
} from "../engine/search-context.js";

export interface PageAttemptRequest {
  followUp?: import("../follow-up.js").FollowUp;
  provider: SearchProvider;
  query: SearchQuery;
  cursor: string | null;
  providerTimeoutMs: number;
  runtime: SearchRuntimeContext;
  rows: JobOpportunity[];
  usage: UsageMetrics[];
  scope?: string;
  unit?: ProviderExecutionUnit;
  computeScopeCap?: (available: number) => number;
  onDispatchStart?: () => void;
}

export interface PageAttemptOutcome {
  issues: SearchError[];
  seeds?: string[];
  observations?: import("../follow-up.js").Observation[];
  upstreamTotal?: number;
  nextCursor: string | null;
  retrieved: number;
  accepted: number;
  timedOutAttempts: number;
  budgetBlocked: boolean;
  candidateLimitBlocked: boolean;
  truncatedByProviderCap: boolean;
  truncatedByScopeCap: boolean;
}

function buildUnitContext(unit?: ProviderExecutionUnit) {
  if (!unit) return undefined;
  return {
    id: unit.id,
    ...(unit.group !== undefined ? { group: unit.group } : {}),
    ...(unit.metadata !== undefined ? { metadata: unit.metadata } : {}),
  };
}

function processPageOpportunities(params: {
  opportunities: unknown[];
  providerId: string;
  scope?: string;
  scopeCap: number;
  runtime: SearchRuntimeContext;
  rows: JobOpportunity[];
  issues: SearchError[];
}) {
  const { opportunities, providerId, scope, scopeCap, runtime, rows, issues } =
    params;
  let accepted = 0;
  let truncatedByProviderCap = false;
  let truncatedByScopeCap = false;

  for (const item of opportunities) {
    const parsed = jobOpportunitySchema.safeParse(item);
    const validSource =
      parsed.success &&
      parsed.data.sources.some((s) => s.provider === providerId);
    if (!validSource) {
      if (!issues.length) {
        issues.push(
          diagnostic(providerId, "invalid-response", false, undefined, scope),
        );
      }
      continue;
    }
    if (!hasCandidateRoom(runtime, rows.length)) {
      truncatedByProviderCap = true;
      break;
    }
    if (accepted >= scopeCap) {
      truncatedByScopeCap = true;
      break;
    }
    if (item && typeof item === "object") {
      transferSearchableContent(item, parsed.data);
    }
    rows.push(parsed.data);
    runtime.totalCandidates++;
    accepted++;
  }

  return { accepted, truncatedByProviderCap, truncatedByScopeCap };
}

function recordPageErrors(
  pageErrors: readonly {
    code: SearchError["code"];
    retryable: boolean;
    retryAfterMs?: number;
  }[],
  providerId: string,
  scope: string | undefined,
  issues: SearchError[],
): number {
  let timedOut = 0;
  for (const issue of pageErrors) {
    if (issue.code === "timeout") timedOut++;
    issues.push(
      diagnostic(
        providerId,
        issue.code,
        issue.retryable,
        issue.retryAfterMs,
        scope,
      ),
    );
  }
  return timedOut;
}

function applyParsedPage(
  response: unknown,
  req: PageAttemptRequest,
  scopeCap: number,
  outcome: PageAttemptOutcome,
): void {
  const { provider, usage, runtime, rows, scope } = req;
  const page = pageSchema.safeParse(response);
  if (!page.success) {
    usage.push({ ...emptyUsage(), requests: 1 });
    outcome.issues.push(
      diagnostic(provider.id, "invalid-response", false, undefined, scope),
    );
    return;
  }

  usage.push(page.data.usage);
  outcome.seeds = page.data.seeds;
  outcome.observations = page.data.observations;
  outcome.retrieved = page.data.opportunities.length;
  outcome.upstreamTotal = page.data.upstreamTotal;
  outcome.nextCursor = page.data.nextCursor;

  const oppResult = processPageOpportunities({
    opportunities:
      req.followUp?.kind === "enrichment" ? [] : page.data.opportunities,
    providerId: provider.id,
    scope,
    scopeCap,
    runtime,
    rows,
    issues: outcome.issues,
  });
  outcome.accepted = oppResult.accepted;
  outcome.truncatedByProviderCap = oppResult.truncatedByProviderCap;
  outcome.truncatedByScopeCap = oppResult.truncatedByScopeCap;
  outcome.timedOutAttempts += recordPageErrors(
    page.data.errors,
    provider.id,
    scope,
    outcome.issues,
  );
}

async function runAttemptInSlot(
  req: PageAttemptRequest,
  outcome: PageAttemptOutcome,
): Promise<void> {
  const { runtime, provider, rows, usage, scope } = req;
  const remainingDeadlineMs = runtime.deadline - runtime.time.monotonic();
  if (remainingDeadlineMs <= 0) runtime.deadlineController.abort();
  runtime.signal.throwIfAborted();

  if (
    req.followUp?.kind !== "enrichment" &&
    !hasCandidateRoom(runtime, rows.length)
  ) {
    outcome.candidateLimitBlocked = true;
    return;
  }
  if (!hasGlobalBudget(runtime)) {
    outcome.budgetBlocked = true;
    return;
  }

  const available = Math.min(
    runtime.maxCandidatesPerProvider - rows.length,
    runtime.maxCandidates - runtime.totalCandidates,
  );
  const scopeCap = req.computeScopeCap
    ? req.computeScopeCap(available)
    : available;
  const pageLimit = Math.max(
    1,
    Math.min(runtime.providerPageSize, scopeCap, available),
  );

  runtime.totalDispatched++;
  const attemptTimeoutMs = Math.max(
    1,
    Math.min(req.providerTimeoutMs, Math.floor(remainingDeadlineMs)),
  );
  const timeout = new AbortController();
  const clear = runtime.time.schedule(() => timeout.abort(), attemptTimeoutMs);
  const attemptSignal = AbortSignal.any([runtime.signal, timeout.signal]);
  req.onDispatchStart?.();

  let dispatched = false;
  let recordedUsage = false;
  const unitContext = buildUnitContext(req.unit);

  try {
    const response = await untilAbort(() => {
      dispatched = true;
      return provider.searchPage(req.query, {
        cursor: req.cursor,
        ...(req.followUp ? { followUp: req.followUp } : {}),
        limit:
          req.followUp?.kind === "enrichment"
            ? req.followUp.urls.length
            : pageLimit,
        signal: attemptSignal,
        timeoutMs: attemptTimeoutMs,
        ...(unitContext ? { unit: unitContext } : {}),
      });
    }, attemptSignal);
    applyParsedPage(response, req, scopeCap, outcome);
    recordedUsage = true;
  } catch {
    if (dispatched && !recordedUsage) {
      usage.push({ ...emptyUsage(), requests: 1 });
    }
    runtime.signal.throwIfAborted();
    if (timeout.signal.aborted) outcome.timedOutAttempts++;
    const code = timeout.signal.aborted ? "timeout" : "unavailable";
    outcome.issues.push(diagnostic(provider.id, code, true, undefined, scope));
  } finally {
    clear();
  }
}

/**
 * Shared single-page dispatch, timeout clamping, schema validation, candidate cap
 * enforcement, and usage accounting for both plain and planned collectors.
 */
export async function executePageAttempt(
  req: PageAttemptRequest,
): Promise<PageAttemptOutcome> {
  const outcome: PageAttemptOutcome = {
    issues: [],
    nextCursor: null,
    retrieved: 0,
    accepted: 0,
    timedOutAttempts: 0,
    budgetBlocked: false,
    candidateLimitBlocked: false,
    truncatedByProviderCap: false,
    truncatedByScopeCap: false,
  };
  await req.runtime.run(
    () => runAttemptInSlot(req, outcome),
    req.runtime.signal,
  );
  return outcome;
}
