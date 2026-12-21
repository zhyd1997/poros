import {
  SearchEngine,
  type ExecutionPolicy,
  type LlmSelection,
  type ProviderExecution,
  type PublicationVerificationPolicy,
  type PublicationVerifier,
  type SearchClock,
  type SearchError,
  type SearchRequest,
  type SearchResult,
} from "@workspace/core";
import {
  containsAnySecret,
  normalizeSecrets,
} from "@workspace/gateway-contracts";
import { builtInProviders } from "@workspace/providers";
import {
  assembleSearchRuntime,
  type AssembleRuntimeParams,
  type AssembledRuntime,
} from "./assembly.js";
import { AgentRuntimeError, type ResolvedExecutionConfig } from "./config.js";
import type { ProjectedSearchResult } from "./projection.js";

export interface CollectRuntimeSecretsParams {
  readonly executionConfig: ResolvedExecutionConfig;
  readonly extraSecrets?: readonly (string | null | undefined)[];
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
}

/**
 * Collect all active runtime secrets (Gateway Bearer tokens and, in direct
 * mode, configured provider / LLM environment credentials) for deterministic
 * redaction and outbound leak checks across CLI, stdio MCP, and remote MCP.
 */
export function collectRuntimeSecrets(
  params: CollectRuntimeSecretsParams,
): string[] {
  const secrets: (string | null | undefined)[] = [];
  if (
    params.executionConfig.mode === "gateway" &&
    params.executionConfig.gateway
  ) {
    secrets.push(params.executionConfig.gateway.token);
  }
  if (params.extraSecrets) {
    secrets.push(...params.extraSecrets);
  }
  if (params.executionConfig.mode === "direct" && params.directEnv) {
    for (const descriptor of builtInProviders) {
      for (const envVar of descriptor.credentialEnvVars) {
        secrets.push(params.directEnv[envVar]);
      }
    }
    secrets.push(params.directEnv.OPENAI_API_KEY);
  }
  return normalizeSecrets(secrets);
}

export function formatSearchErrorTarget(
  error: Pick<SearchError, "provider" | "scope">,
): string {
  if (!error.provider) return "query-expansion";
  return error.scope ? `${error.provider} [${error.scope}]` : error.provider;
}

export function formatProviderPlanSummary(
  provider: ProviderExecution,
): string | null {
  if (!provider.strategy && !provider.scopes?.length) return null;
  const parts: string[] = [];
  if (provider.strategy) parts.push(provider.strategy);
  if (provider.scopes?.length) {
    const executed = provider.scopes.filter((s) => s.status !== "skipped");
    const skipped = provider.scopes.filter((s) => s.status === "skipped");
    const failed = provider.scopes.filter((s) => s.status === "failed");
    parts.push(`${executed.length}/${provider.scopes.length} scopes executed`);
    if (skipped.length) {
      parts.push(
        "skipped: " +
          skipped.map((s) => `${s.scope} (${s.stopReason})`).join(", "),
      );
    }
    if (failed.length) {
      parts.push(
        "failed: " +
          failed.map((s) => `${s.scope} (${s.stopReason})`).join(", "),
      );
    }
  } else {
    if (provider.configuredScopes?.length) {
      parts.push("scopes: " + provider.configuredScopes.join(", "));
    }
    if (
      provider.plannedUnits !== undefined &&
      provider.executedUnits !== undefined
    ) {
      parts.push(`${provider.executedUnits}/${provider.plannedUnits} units`);
    }
  }
  return `${provider.provider} [${parts.join(" · ")}]`;
}

export interface SearchExecutionDiagnostics {
  readonly errorLines: string[];
  readonly providerWarnings: string[];
  readonly responseLimitNotice: string | null;
  readonly resultLimitNotice: string | null;
}

export function collectExecutionDiagnostics(
  result: Pick<ProjectedSearchResult, "metadata" | "errors">,
): SearchExecutionDiagnostics {
  const errorLines = result.errors.map(
    (issue) => `${formatSearchErrorTarget(issue)} — ${issue.code}`,
  );
  const providerWarnings: string[] = [];
  for (const p of result.metadata.providers) {
    if (p.status !== "complete") {
      const planSummary = formatProviderPlanSummary(p);
      providerWarnings.push(
        planSummary
          ? `${p.provider} — ${p.status} (${p.stopReason}) · ${planSummary.slice(p.provider.length + 1)}`
          : `${p.provider} — ${p.status} (${p.stopReason})`,
      );
    }
  }
  const rl = result.metadata.responseLimit;
  const responseLimitNotice = rl?.limited
    ? `Output limited by response byte budget (${rl.maxResponseBytes} bytes): returned ${rl.returnedCount} of ${rl.originalCount} opportunities (${rl.omittedCount} omitted).`
    : null;
  const countLimit = result.metadata.resultLimit;
  const resultLimitNotice = countLimit?.limited
    ? `Result count capped by maxResults (${countLimit.maxResults}): returned ${countLimit.returnedCount} of ${countLimit.totalMatched} matched opportunities (${countLimit.omittedCount} omitted).`
    : null;
  return {
    errorLines,
    providerWarnings,
    responseLimitNotice,
    resultLimitNotice,
  };
}

export interface ExecuteAssembledSearchParams {
  readonly request: SearchRequest;
  readonly providers: readonly string[];
  readonly policy?: Partial<ExecutionPolicy>;
  readonly llm?: LlmSelection;
  readonly signal?: AbortSignal;
  readonly clock?: SearchClock;
  readonly verification?: Partial<PublicationVerificationPolicy>;
  readonly publicationVerifier?: PublicationVerifier;
  /**
   * Either supply an already-assembled runtime (e.g., CLI reusing `catalog`)
   * or supply `assembly` params to assemble on demand.
   */
  readonly assembled?: AssembledRuntime;
  readonly assembly?: AssembleRuntimeParams;
  /**
   * Optional list of secrets to verify against the resulting SearchResult.
   * When provided and non-empty, throws `AgentRuntimeError(EXECUTION_FAILED)`
   * if any secret appears in the result envelope.
   */
  readonly guardSecrets?: readonly string[];
}

/**
 * Shared, host-policy-neutral Core search invocation primitive used by both
 * trusted local CLI (`apps/cli`) and `AgentRuntime` (`apps/mcp-local`, `apps/mcp-worker`).
 *
 * Intentionally does NOT impose hosted MCP execution bounds or hosted byte
 * ceilings so local CLI workloads remain unrestricted while sharing runtime
 * assembly, Core SearchEngine invocation, cancellation propagation, and
 * optional secret-leak checks.
 */
export async function executeAssembledSearch(
  params: ExecuteAssembledSearchParams,
): Promise<SearchResult> {
  // Retrieval timestamps follow the injected clock. Wall-clock milliseconds
  // otherwise make identical observations collapse differently on each run.
  const clock = params.clock;
  const assembly =
    params.assembly && clock && !params.assembly.providerDeps?.now
      ? {
          ...params.assembly,
          providerDeps: {
            ...params.assembly.providerDeps,
            now: () => new Date(clock.now()),
          },
        }
      : params.assembly;
  const assembled =
    params.assembled ??
    (assembly ? assembleSearchRuntime(assembly) : undefined);
  if (!assembled) {
    throw new AgentRuntimeError({
      code: "CONFIGURATION_ERROR",
      message: "Either assembled runtime or assembly parameters are required.",
    });
  }

  const engine = new SearchEngine(
    assembled.registry,
    params.clock,
    assembled.expanders,
  );

  const result = await engine.search(params.request, {
    providers: [...params.providers],
    ...(params.policy !== undefined ? { policy: params.policy } : {}),
    ...(params.llm !== undefined ? { llm: params.llm } : {}),
    ...(params.verification !== undefined
      ? { verification: params.verification }
      : {}),
    ...(params.publicationVerifier !== undefined
      ? { publicationVerifier: params.publicationVerifier }
      : {}),
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
  });

  if (
    params.guardSecrets &&
    params.guardSecrets.length > 0 &&
    containsAnySecret(result, params.guardSecrets)
  ) {
    throw new AgentRuntimeError({
      code: "EXECUTION_FAILED",
      message:
        "Search result was blocked by output secret-redaction safeguard.",
    });
  }

  return result;
}
