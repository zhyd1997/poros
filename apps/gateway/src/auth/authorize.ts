import type { GatewayOperation } from "@workspace/gateway-contracts";
import type { AuthenticatedPrincipal } from "./principals.js";

export type AuthorizationResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "provider-not-allowed" | "operation-not-allowed";
    };

/**
 * Enforce principal-level provider and operation allowlists strictly before
 * credential resolution, quota reservation, or upstream dispatch.
 */
export function authorizeProviderOperation(
  principal: AuthenticatedPrincipal,
  providerId: string,
  operation: GatewayOperation,
): AuthorizationResult {
  if (!principal.allowedProviders.includes(providerId)) {
    return { allowed: false, reason: "provider-not-allowed" };
  }
  if (!principal.allowedOperations.includes(operation)) {
    return { allowed: false, reason: "operation-not-allowed" };
  }
  return { allowed: true };
}
