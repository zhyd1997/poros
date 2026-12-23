import type { FollowUp, FollowUpPolicy } from "../follow-up.js";
import type { SearchProvider } from "../provider.js";
import type { UsageMetrics } from "../result.js";
import { diagnostic, totalUsage } from "../page.js";
import {
  resolveProviderBudget,
  resolveProviderTimeoutMs,
  hasGlobalBudget,
  type SearchRuntimeContext,
} from "../engine/search-context.js";
import { executePageAttempt } from "./page-attempt.js";
import type { ProviderCollectionResult } from "./provider-collector.js";

export interface FollowUpContext {
  provider: SearchProvider;
  run: ProviderCollectionResult;
  runtime: SearchRuntimeContext;
}
export async function dispatchFollowUp(
  ctx: FollowUpContext,
  policy: FollowUpPolicy,
  followUp: FollowUp,
  scope?: string,
) {
  const { provider, runtime, run } = ctx;
  const { execution } = run;
  if (
    runtime.signal.aborted ||
    !hasGlobalBudget(runtime) ||
    execution.attempts >= resolveProviderBudget(runtime.policy, provider.id)
  )
    return;
  if (execution.status !== "complete") return;
  const usage: UsageMetrics[] = [];
  const start = runtime.time.monotonic();
  const query = { text: followUp.kind, filters: {} };
  try {
    const outcome = await executePageAttempt({
      provider,
      runtime,
      rows: run.rows,
      usage,
      query,
      cursor: null,
      followUp,
      scope,
      ...(scope ? { unit: { id: followUp.kind, group: scope, query } } : {}),
      providerTimeoutMs: Math.min(
        policy.timeoutMs,
        resolveProviderTimeoutMs(runtime.policy, provider.id),
      ),
      onDispatchStart: () => {
        execution.attempts++;
      },
    });
    if (outcome.timedOutAttempts)
      execution.timedOutAttempts =
        (execution.timedOutAttempts ?? 0) + outcome.timedOutAttempts;
    run.errors.push(...outcome.issues);
    if (outcome.issues.length)
      execution.stopReason = outcome.timedOutAttempts ? "timeout" : "error";
    return outcome;
  } catch {
    const deadline = runtime.deadlineController.signal.aborted;
    execution.stopReason = deadline ? "deadline" : "cancelled";
    run.errors.push(
      diagnostic(provider.id, deadline ? "timeout" : "cancelled"),
    );
  } finally {
    if (run.errors.length) execution.status = "partial";
    execution.latencyMs += Math.max(0, runtime.time.monotonic() - start);
    execution.usage = totalUsage([execution.usage, ...usage]);
  }
}

// Only the original search units supply seeds. Child pages never schedule more seeds.
export async function discoverJobs(ctx: FollowUpContext) {
  const { run, provider, runtime } = ctx;
  const policy = provider.discovery;
  if (!policy || !run.seeds) return;
  const groups = groupSeeds(run.seeds, policy);
  let remaining = policy.maxCandidates;
  let requests = policy.maxRequests;
  for (const [scope, group] of groups) {
    const size = Math.min(runtime.providerPageSize, 5);
    while (remaining > 0 && requests > 0 && group.length) {
      const urls = group.splice(
        0,
        Math.min(
          size,
          remaining,
          runtime.maxCandidates - runtime.totalCandidates,
          runtime.maxCandidatesPerProvider - run.rows.length,
        ),
      );
      if (!urls.length) return;
      const outcome = await dispatchFollowUp(
        ctx,
        policy,
        { kind: "discovery", urls },
        scope,
      );
      if (!outcome) return;
      remaining -= urls.length;
      requests--;
      run.execution.retrieved += outcome.retrieved;
      run.execution.valid += outcome.accepted;
    }
  }
}

function groupSeeds(
  seeds: Map<string, string | undefined>,
  policy: FollowUpPolicy,
) {
  const groups = new Map<string | undefined, string[]>();
  for (const [url, scope] of seeds) {
    if (!policy.accepts(url)) continue;
    const group = groups.get(scope) ?? [];
    group.push(url);
    groups.set(scope, group);
  }
  return groups;
}
