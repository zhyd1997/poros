import type { ExecutionPolicy } from "@workspace/core";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { findBuiltInProvider } from "@workspace/providers";
import { providerTimeoutCeilingFor, type AgentHostBounds } from "./limits.js";
import type { AgentSearchInput } from "./schemas.js";

export function resolveEffectiveProviderMaxTimeouts(
  hostBounds: AgentHostBounds,
  gatewayCaps?: CapabilitiesResponse,
): Record<string, number> {
  const effectiveMaxTimeout = gatewayCaps
    ? Math.min(hostBounds.maxTimeoutMs, gatewayCaps.limits.maxTimeoutMs)
    : hostBounds.maxTimeoutMs;
  const out: Record<string, number> = {};

  const candidateIds = new Set<string>([
    ...Object.keys(hostBounds.providerMaxTimeouts),
    ...Object.keys(gatewayCaps?.limits.providerMaxTimeoutMs ?? {}),
  ]);

  for (const id of candidateIds) {
    const hostCeiling = providerTimeoutCeilingFor(hostBounds, id);
    const gatewayCeiling = gatewayCaps
      ? (gatewayCaps.limits.providerMaxTimeoutMs?.[id] ??
        gatewayCaps.limits.maxTimeoutMs)
      : hostCeiling;
    const effective = Math.max(
      100,
      Math.min(hostCeiling, gatewayCeiling, hostBounds.maxProviderTimeoutMs),
    );
    if (effective !== effectiveMaxTimeout) {
      out[id] = effective;
    }
  }
  return out;
}

export function resolveEffectiveBounds(
  hostBounds: AgentHostBounds,
  gatewayCaps?: CapabilitiesResponse,
): AgentHostBounds {
  if (!gatewayCaps) return hostBounds;
  const providerMaxTimeouts = resolveEffectiveProviderMaxTimeouts(
    hostBounds,
    gatewayCaps,
  );
  return {
    ...hostBounds,
    maxProviderPageSize: Math.min(
      hostBounds.maxProviderPageSize,
      gatewayCaps.limits.maxPageSize,
    ),
    maxTimeoutMs: Math.min(
      hostBounds.maxTimeoutMs,
      gatewayCaps.limits.maxTimeoutMs,
    ),
    providerMaxTimeouts,
  };
}

export function resolveDefaultProviderTimeouts(
  selectedProviders: readonly string[],
  rawExecution: AgentSearchInput["execution"] | undefined,
  boundedPolicy: ExecutionPolicy,
  bounds: AgentHostBounds,
): Record<string, number> | undefined {
  const resolved: Record<string, number> = {
    ...boundedPolicy.providerTimeouts,
  };
  const callerSetGlobalTimeout = rawExecution?.timeoutMs !== undefined;
  for (const providerId of selectedProviders) {
    if (resolved[providerId] !== undefined) continue;
    if (callerSetGlobalTimeout) continue;
    const descriptor = findBuiltInProvider(providerId);
    if (!descriptor?.defaultTimeoutMs) continue;
    const ceiling = providerTimeoutCeilingFor(bounds, providerId);
    if (
      descriptor.defaultTimeoutMs > boundedPolicy.timeoutMs &&
      ceiling > boundedPolicy.timeoutMs
    ) {
      resolved[providerId] = Math.min(
        descriptor.defaultTimeoutMs,
        ceiling,
        bounds.maxProviderTimeoutMs,
        boundedPolicy.deadlineMs,
      );
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}
