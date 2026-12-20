import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import type { RequestLifecycle } from "./lifecycle.js";

export interface OperationCallContext {
  readonly signal?: AbortSignal;
  readonly deadlineAtMs?: number;
  readonly gatewayToken?: string;
  readonly gatewayCapabilities?: CapabilitiesResponse;
}

export interface OperationContext {
  readonly call: OperationCallContext | undefined;
  readonly lifecycle: RequestLifecycle;
  peekCapabilities(): CapabilitiesResponse | undefined;
  getCapabilities(): Promise<CapabilitiesResponse | undefined>;
  dispose(): void;
}

export function createOperationContext(options: {
  readonly call?: OperationCallContext;
  readonly lifecycle: RequestLifecycle;
  readonly discover: (
    lifecycle: RequestLifecycle,
    call: OperationCallContext | undefined,
  ) => Promise<CapabilitiesResponse | undefined>;
}): OperationContext {
  let cached = options.call?.gatewayCapabilities;
  let inflight: Promise<CapabilitiesResponse | undefined> | undefined;
  let disposed = false;

  return {
    call: options.call,
    lifecycle: options.lifecycle,
    peekCapabilities() {
      return cached;
    },
    async getCapabilities() {
      if (disposed) {
        throw new Error("Operation context has been disposed.");
      }
      if (cached) return cached;
      if (!inflight) {
        inflight = options
          .discover(options.lifecycle, options.call)
          .then((capabilities) => {
            cached = capabilities;
            return capabilities;
          });
      }
      return inflight;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      inflight = undefined;
      cached = undefined;
      options.lifecycle.dispose();
    },
  };
}
