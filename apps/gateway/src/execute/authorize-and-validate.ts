import {
  containsAnySecret,
  normalizeSecrets,
} from "@workspace/gateway-contracts";
import type { Context } from "hono";
import { authorizeProviderOperation } from "../auth/authorize.js";
import { jsonGatewayError } from "../http-error.js";
import { enforceExpensiveOperationRateLimit } from "../middleware/rate-limit.js";
import {
  findGatewayProvider,
  validateGatewaySearchInput,
  type RegisteredGatewayProvider,
} from "../providers/registry.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";
import type { ParsedExecuteContext } from "./parse-request.js";

export type AuthorizeExecuteResult =
  | { readonly ok: true; readonly entry: RegisteredGatewayProvider }
  | { readonly ok: false; readonly response: Response };

function validateOperationInput(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
  ctx: ParsedExecuteContext,
): Response | null {
  const { providerId, operation, requestScope, execRequest, now } = ctx;
  const runtimeConfig = c.get("runtimeConfig");
  if (execRequest.operation === "search") {
    try {
      if (
        containsAnySecret(
          execRequest.input.followUp,
          normalizeSecrets([c.get("rawToken")]),
        )
      ) {
        throw new TypeError("Invalid follow-up URL");
      }
      validateGatewaySearchInput({
        providerId,
        input: execRequest.input,
        fetchImpl: deps.fetch ?? fetch,
        now,
      });
      return null;
    } catch {
      return jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message: "Invalid provider options or pagination parameters.",
        source: "gateway",
        scope: requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        operation,
        event: "gateway.execute.invalid_options",
        logSink: deps.logSink,
        now: deps.now,
      });
    }
  }
  if (
    runtimeConfig.llmPolicy?.allowedModels.includes(execRequest.input.model)
  ) {
    return null;
  }
  return jsonGatewayError(c, {
    code: "INVALID_REQUEST",
    message: "Requested LLM model is not permitted.",
    source: "gateway",
    usage: { upstreamDispatched: false, requests: 0 },
    provider: providerId,
    operation,
    event: "gateway.execute.disallowed_model",
    logSink: deps.logSink,
    now: deps.now,
  });
}

function checkProviderAvailability(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
  ctx: ParsedExecuteContext,
  entry: RegisteredGatewayProvider | undefined,
): Response | null {
  const { providerId, operation, requestScope } = ctx;
  const base = {
    source: "gateway" as const,
    scope: requestScope,
    usage: { upstreamDispatched: false, requests: 0 },
    provider: providerId,
    operation,
    logSink: deps.logSink,
    now: deps.now,
  };
  if (!entry) {
    return jsonGatewayError(c, {
      ...base,
      code: "UNSUPPORTED_OPERATION",
      message: "Provider is not registered in this Gateway.",
      event: "gateway.execute.unknown_provider",
    });
  }
  if (!entry.operations.includes(operation)) {
    return jsonGatewayError(c, {
      ...base,
      code: "UNSUPPORTED_OPERATION",
      message: "Operation is not supported for this provider.",
      event: "gateway.execute.unsupported_operation",
    });
  }
  if (!entry.available) {
    return jsonGatewayError(c, {
      ...base,
      code: "PROVIDER_UNAVAILABLE",
      message: entry.unavailableReason ?? "Provider is currently unavailable.",
      event: "gateway.execute.provider_unavailable",
    });
  }
  return null;
}

export async function authorizeAndValidateExecution(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
  ctx: ParsedExecuteContext,
): Promise<AuthorizeExecuteResult> {
  const { principal, providerId, operation, requestScope } = ctx;
  const authz = authorizeProviderOperation(principal, providerId, operation);
  if (!authz.allowed) {
    const message =
      authz.reason === "provider-not-allowed"
        ? "Caller is not authorized to access this provider."
        : "Caller is not authorized to perform this operation.";
    return {
      ok: false,
      response: jsonGatewayError(c, {
        code: "AUTHORIZATION_FAILED",
        message,
        source: "gateway",
        scope: requestScope,
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        operation,
        event: "gateway.execute.forbidden",
        logSink: deps.logSink,
        now: deps.now,
      }),
    };
  }
  const entry = findGatewayProvider(providerId, c.get("runtimeConfig"));
  const availabilityError = checkProviderAvailability(c, deps, ctx, entry);
  if (availabilityError || !entry) {
    return { ok: false, response: availabilityError! };
  }
  if (entry.expensive || operation === "expand") {
    const limited = await enforceExpensiveOperationRateLimit(
      c,
      principal,
      providerId,
      operation,
      deps,
    );
    if (limited) return { ok: false, response: limited };
  }
  const inputError = validateOperationInput(c, deps, ctx);
  if (inputError) return { ok: false, response: inputError };
  return { ok: true, entry };
}
