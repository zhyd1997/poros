import type { PublicationVerifier, SearchClock } from "@workspace/core";
import type { GatewayClientDependencies } from "@workspace/gateway-client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import type { ProviderRuntimeDependencies } from "@workspace/providers";
import {
  buildCapabilitiesResult,
  formatThrownValidationError,
  formatValidationResult,
  throwIfFatalSearchIssue,
} from "./capabilities-builder.js";
import { buildListProvidersResult } from "./catalog-builder.js";
import { AgentRuntimeError, type ResolvedExecutionConfig } from "./config.js";
import { collectRuntimeSecrets } from "./execution.js";
import { parseSearchInputEnvelope } from "./input-validation.js";
import { resolveHostBounds, type AgentHostBounds } from "./limits.js";
import {
  createOperationContext,
  type OperationContext,
} from "./operation-context.js";
import type { ProjectedSearchResult } from "./projection.js";
import {
  AGENT_SCHEMA_VERSION,
  POROS_VERSION,
  listProvidersInputSchema,
  validateRequestResultSchema,
  type AgentCapabilitiesResult,
  type AgentSearchInput,
  type ExecutionMode,
  type ListProvidersInput,
  type ListProvidersResult,
  type ValidateRequestResult,
} from "./schemas.js";
import { executeSearchPlan } from "./search-executor.js";
import { createSearchPlan } from "./search-plan.js";

export interface AgentCallContext {
  readonly signal?: AbortSignal;
  /**
   * Optional absolute UTC epoch deadline (ms) for the enclosing host request
   * lifecycle. Never resets across auth, validation, search, or response stages.
   */
  readonly deadlineAtMs?: number;
  /**
   * Optional per-request Gateway Bearer token (e.g., forwarded from an HTTP
   * Authorization header in remote MCP Workers). Never accepted from tool input.
   */
  readonly gatewayToken?: string;
  /**
   * Optional pre-verified Gateway capabilities snapshot for this single request.
   */
  readonly gatewayCapabilities?: CapabilitiesResponse;
  /**
   * Optional wire-byte measurer (e.g., MCP CallToolResult + text summary +
   * JSON-RPC/SSE framing overhead) used by deterministic result fitting.
   */
  readonly measureResponseBytes?: (candidate: ProjectedSearchResult) => number;
}

export type AgentRuntimeAuthMetadata = Readonly<
  AgentCapabilitiesResult["authentication"]
>;

export interface AgentRuntimeOptions {
  readonly executionConfig: ResolvedExecutionConfig;
  readonly availableExecutionModes?: readonly ExecutionMode[];
  readonly hostBounds?: Partial<AgentHostBounds>;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly directLlmOptions?: Record<string, unknown>;
  readonly fixtureLlmQueries?: Readonly<Record<string, string[]>>;
  readonly gatewayBaseUrlOverride?: string;
  readonly allowInsecureLocalhost?: boolean;
  readonly gatewayDeps?: GatewayClientDependencies;
  readonly providerDeps?: Partial<ProviderRuntimeDependencies>;
  readonly publicationVerifier?: PublicationVerifier;
  readonly llmFetch?: typeof fetch;
  readonly clock?: SearchClock;
  readonly authMetadata?: AgentRuntimeAuthMetadata;
  readonly version?: string;
}

export class AgentRuntime {
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly version: string;
  readonly #options: AgentRuntimeOptions;

  constructor(options: AgentRuntimeOptions) {
    this.#options = options;
    this.executionMode = options.executionConfig.mode;
    this.hostBounds = resolveHostBounds(options.hostBounds);
    this.version = options.version ?? POROS_VERSION;
  }

  #nowMs(): number {
    return (
      this.#options.clock?.now() ??
      this.#options.gatewayDeps?.now?.() ??
      Date.now()
    );
  }

  getRedactSecrets(context?: AgentCallContext): string[] {
    return collectRuntimeSecrets({
      executionConfig: this.#options.executionConfig,
      extraSecrets: context?.gatewayToken ? [context.gatewayToken] : undefined,
      directEnv: this.#options.directEnv,
    });
  }

  #createOperation(
    context: AgentCallContext | undefined,
    deadlineMs: number,
    stageMessages: {
      readonly cancelled: string;
      readonly timeout: string;
      readonly unavailable: string;
    },
  ): OperationContext {
    return createOperationContext({
      factory: {
        executionConfig: this.#options.executionConfig,
        hostBounds: this.hostBounds,
        gatewayBaseUrlOverride: this.#options.gatewayBaseUrlOverride,
        allowInsecureLocalhost: this.#options.allowInsecureLocalhost,
        gatewayDeps: this.#options.gatewayDeps,
      },
      callContext: context,
      secrets: this.getRedactSecrets(context),
      deadlineMs,
      now: () => this.#nowMs(),
      schedule: this.#options.clock
        ? (cb, ms) => this.#options.clock!.schedule(cb, ms)
        : undefined,
      stageMessages,
    });
  }

  getCapabilities(context?: AgentCallContext): AgentCapabilitiesResult {
    return buildCapabilitiesResult({
      version: this.version,
      executionMode: this.executionMode,
      availableExecutionModes: this.#options.availableExecutionModes ?? [
        this.executionMode,
      ],
      hostBounds: this.hostBounds,
      authMetadata: this.#options.authMetadata,
      gatewayCapabilities: context?.gatewayCapabilities,
    });
  }

  async listProviders(
    rawInput: ListProvidersInput = {},
    context?: AgentCallContext,
  ): Promise<ListProvidersResult> {
    const op = this.#createOperation(context, this.hostBounds.maxDeadlineMs, {
      cancelled: "Request was cancelled.",
      timeout: "Request exceeded configured lifecycle deadline.",
      unavailable: "Unable to query Poros Gateway capabilities.",
    });
    try {
      op.assertActive();
      const parsed = listProvidersInputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: "Invalid arguments for poros_list_providers.",
        });
      }
      const gatewayCapabilities =
        this.executionMode === "gateway"
          ? await op.getCapabilities()
          : undefined;
      return buildListProvidersResult({
        executionMode: this.executionMode,
        hostBounds: this.hostBounds,
        includeUnsupported: parsed.data.includeUnsupported ?? true,
        defaultProviderOptions: this.#options.defaultProviderOptions,
        directEnv: this.#options.directEnv,
        gatewayCapabilities,
        secrets: op.secrets,
      });
    } finally {
      op.dispose();
    }
  }

  async validateRequest(
    rawInput: unknown,
    context?: AgentCallContext,
  ): Promise<ValidateRequestResult> {
    const envelope = parseSearchInputEnvelope(
      rawInput,
      this.getRedactSecrets(context),
    );
    if (envelope.payloadTooLarge || !envelope.parsed) {
      return validateRequestResultSchema.parse({
        schemaVersion: AGENT_SCHEMA_VERSION,
        valid: false,
        executionMode: this.executionMode,
        validationScope: {
          local: true,
          gateway: false,
          gatewaySkippedReason: envelope.payloadTooLarge
            ? "Local validation failed due to payload size."
            : "Skipped Gateway validation because local schema validation failed.",
        },
        issues: envelope.issues,
      });
    }
    const op = this.#createOperation(context, this.hostBounds.maxDeadlineMs, {
      cancelled: "Validation was cancelled.",
      timeout: "Validation exceeded configured lifecycle deadline.",
      unavailable: "Poros Gateway is unavailable during request validation.",
    });
    try {
      op.assertActive();
      const plan = await createSearchPlan({
        parsedInput: envelope.parsed,
        executionMode: this.executionMode,
        hostBounds: this.hostBounds,
        defaultProviderOptions: this.#options.defaultProviderOptions,
        directEnv: this.#options.directEnv,
        directLlmOptions: this.#options.directLlmOptions,
        fixtureLlmQueries: this.#options.fixtureLlmQueries,
        checkGateway: envelope.checkGateway,
        fetchGatewayCapabilities: true,
        op,
        initialIssues: envelope.issues,
      });
      return formatValidationResult(this.executionMode, plan);
    } catch (error) {
      if (
        !(error instanceof AgentRuntimeError) ||
        error.code === "REQUEST_CANCELLED" ||
        error.code === "REQUEST_TIMEOUT"
      ) {
        throw error;
      }
      return formatThrownValidationError(
        this.executionMode,
        error,
        op.peekCapabilities()?.contractVersion,
      );
    } finally {
      op.dispose();
    }
  }

  async search(
    rawInput: AgentSearchInput | unknown,
    context?: AgentCallContext,
  ): Promise<ProjectedSearchResult> {
    const envelope = parseSearchInputEnvelope(
      rawInput,
      this.getRedactSecrets(context),
    );
    const forbidden = envelope.issues.filter(
      (i) => i.code === "forbidden-input-field",
    );
    if (forbidden.length > 0) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: `Forbidden input field(s): ${forbidden.map((i) => i.path).join(", ")}. Credentials and Gateway endpoints must never be passed in tool payloads.`,
      });
    }
    if (!envelope.parsed) {
      const first = envelope.issues[0];
      const prefix = first?.path ? `${first.path}: ` : "";
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: `Invalid search request (${prefix}${first?.message ?? "schema validation failed"}).`,
      });
    }
    const initialDeadlineMs = Math.min(
      envelope.parsed.execution?.deadlineMs ?? 30_000,
      this.hostBounds.maxDeadlineMs,
    );
    const op = this.#createOperation(context, initialDeadlineMs, {
      cancelled: "Search was cancelled.",
      timeout: "Search exceeded configured lifecycle deadline.",
      unavailable: "Poros Gateway is unavailable.",
    });
    try {
      if (op.lifecycle.isTimedOut()) {
        throw new AgentRuntimeError({
          code: "REQUEST_TIMEOUT",
          message: "Search exceeded configured lifecycle deadline.",
          status: 504,
        });
      }
      const plan = await createSearchPlan({
        parsedInput: envelope.parsed,
        executionMode: this.executionMode,
        hostBounds: this.hostBounds,
        defaultProviderOptions: this.#options.defaultProviderOptions,
        directEnv: this.#options.directEnv,
        directLlmOptions: this.#options.directLlmOptions,
        fixtureLlmQueries: this.#options.fixtureLlmQueries,
        checkGateway: true,
        fetchGatewayCapabilities: false,
        op,
      });
      throwIfFatalSearchIssue(plan.issues, envelope.rawHasProfile);
      if (op.lifecycle.isTimedOut()) {
        throw new AgentRuntimeError({
          code: "REQUEST_TIMEOUT",
          message: "Search exceeded configured lifecycle deadline.",
          status: 504,
        });
      }
      return await executeSearchPlan({
        plan,
        op,
        hostBounds: this.hostBounds,
        executionConfig: this.#options.executionConfig,
        directEnv: this.#options.directEnv,
        gatewayDeps: this.#options.gatewayDeps,
        providerDeps: this.#options.providerDeps,
        publicationVerifier: this.#options.publicationVerifier,
        llmFetch: this.#options.llmFetch,
        clock: this.#options.clock,
        nowMs: () => this.#nowMs(),
        measureResponseBytes: context?.measureResponseBytes,
      });
    } finally {
      op.dispose();
    }
  }
}

export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
  return new AgentRuntime(options);
}
