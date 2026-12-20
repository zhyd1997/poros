import type {
  GatewayExecuteRequest,
  GatewayOperation,
} from "@workspace/gateway-contracts";
import type { Context } from "hono";
import type { GatewayRuntimeConfig } from "../config.js";
import { jsonGatewayError } from "../http-error.js";
import {
  findGatewayProvider,
  validateGatewaySearchInput,
  type RegisteredGatewayProvider,
} from "../providers/registry.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export type ValidatedProviderOperation =
  | { readonly ok: false; readonly response: Response }
  | { readonly ok: true; readonly entry: RegisteredGatewayProvider };

export function validateProviderOperation(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly runtimeConfig: GatewayRuntimeConfig;
  readonly providerId: string;
  readonly operation: GatewayOperation;
  readonly requestScope?: string;
}): ValidatedProviderOperation {
  const entry = findGatewayProvider(params.providerId, params.runtimeConfig);
  if (!entry) {
    return {
      ok: false,
      response: jsonGatewayError(params.c, {
        code: "UNSUPPORTED_OPERATION",
        message: "Provider is not registered in this Gateway.",
        source: "gateway",
        scope: params.requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: params.providerId,
        operation: params.operation,
        event: "gateway.execute.unknown_provider",
        logSink: params.deps.logSink,
        now: params.deps.now,
      }),
    };
  }
  if (!entry.operations.includes(params.operation)) {
    return {
      ok: false,
      response: jsonGatewayError(params.c, {
        code: "UNSUPPORTED_OPERATION",
        message: "Operation is not supported for this provider.",
        source: "gateway",
        scope: params.requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: params.providerId,
        operation: params.operation,
        event: "gateway.execute.unsupported_operation",
        logSink: params.deps.logSink,
        now: params.deps.now,
      }),
    };
  }
  if (!entry.available) {
    return {
      ok: false,
      response: jsonGatewayError(params.c, {
        code: "PROVIDER_UNAVAILABLE",
        message:
          entry.unavailableReason ?? "Provider is currently unavailable.",
        source: "gateway",
        scope: params.requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: params.providerId,
        operation: params.operation,
        event: "gateway.execute.provider_unavailable",
        logSink: params.deps.logSink,
        now: params.deps.now,
      }),
    };
  }
  return { ok: true, entry };
}

export function validateOperationInput(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly runtimeConfig: GatewayRuntimeConfig;
  readonly providerId: string;
  readonly operation: GatewayOperation;
  readonly execRequest: GatewayExecuteRequest;
  readonly requestScope?: string;
  readonly fetchImpl: typeof fetch;
  readonly now: () => Date;
}): Response | undefined {
  if (params.execRequest.operation === "search") {
    try {
      validateGatewaySearchInput({
        providerId: params.providerId,
        input: params.execRequest.input,
        fetchImpl: params.fetchImpl,
        now: params.now,
      });
    } catch {
      return jsonGatewayError(params.c, {
        code: "INVALID_REQUEST",
        message: "Invalid provider options or pagination parameters.",
        source: "gateway",
        scope: params.requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: params.providerId,
        operation: params.operation,
        event: "gateway.execute.invalid_options",
        logSink: params.deps.logSink,
        now: params.deps.now,
      });
    }
    return undefined;
  }
  if (
    !params.runtimeConfig.llmPolicy ||
    !params.runtimeConfig.llmPolicy.allowedModels.includes(
      params.execRequest.input.model,
    )
  ) {
    return jsonGatewayError(params.c, {
      code: "INVALID_REQUEST",
      message: "Requested LLM model is not permitted.",
      source: "gateway",
      usage: { upstreamDispatched: false, requests: 0 },
      provider: params.providerId,
      operation: params.operation,
      event: "gateway.execute.disallowed_model",
      logSink: params.deps.logSink,
      now: params.deps.now,
    });
  }
  return undefined;
}
