import { GatewayClient, GatewayClientError } from "@workspace/gateway-client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { AgentRuntimeError } from "./config.js";
import { mapGatewayClientError } from "./gateway-errors.js";
import {
  isAbortError,
  isTimeoutError,
  raceWithSignal,
  type RequestLifecycle,
} from "./lifecycle.js";
import type { OperationCallContext } from "./operation-context.js";

export async function discoverGatewayCapabilities(params: {
  readonly executionMode: string;
  readonly lifecycle: RequestLifecycle;
  readonly context: OperationCallContext | undefined;
  readonly secrets: readonly string[];
  readonly resolveClient: (
    context: OperationCallContext | undefined,
    remainingMs?: number,
  ) => GatewayClient;
  readonly messages: {
    readonly cancelled: string;
    readonly timeout: string;
    readonly unavailable: string;
  };
}): Promise<CapabilitiesResponse | undefined> {
  if (params.executionMode !== "gateway") return undefined;
  if (params.context?.gatewayCapabilities) {
    return params.context.gatewayCapabilities;
  }
  if (params.lifecycle.isCallerCancelled()) {
    throw new AgentRuntimeError({
      code: "REQUEST_CANCELLED",
      message: params.messages.cancelled,
      status: 408,
    });
  }
  if (params.lifecycle.isTimedOut()) {
    throw new AgentRuntimeError({
      code: "REQUEST_TIMEOUT",
      message: params.messages.timeout,
      status: 504,
    });
  }
  const client = params.resolveClient(
    params.context,
    params.lifecycle.remainingMs(),
  );
  try {
    return await raceWithSignal(
      client.capabilities(params.lifecycle.signal),
      params.lifecycle.signal,
    );
  } catch (error) {
    if (params.lifecycle.isCallerCancelled()) {
      throw new AgentRuntimeError({
        code: "REQUEST_CANCELLED",
        message: params.messages.cancelled,
        status: 408,
      });
    }
    if (
      params.lifecycle.isTimedOut() ||
      isTimeoutError(error, params.lifecycle)
    ) {
      throw new AgentRuntimeError({
        code: "REQUEST_TIMEOUT",
        message: params.messages.timeout,
        status: 504,
      });
    }
    if (isAbortError(error, params.context?.signal)) {
      throw new AgentRuntimeError({
        code: "REQUEST_CANCELLED",
        message: params.messages.cancelled,
        status: 408,
      });
    }
    if (error instanceof GatewayClientError) {
      throw mapGatewayClientError(error, params.secrets);
    }
    throw new AgentRuntimeError({
      code: "GATEWAY_UNAVAILABLE",
      message: params.messages.unavailable,
      retryable: true,
    });
  }
}
