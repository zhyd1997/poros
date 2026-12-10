import {
  resolveServiceIdentity,
  type BuildIdentityEnv,
  type ServiceIdentityFields,
} from "@workspace/gateway-contracts";

/** Fallback app version when POROS_VERSION var is unset (kept in sync with package.json). */
export const GATEWAY_APP_VERSION = "0.3.4";
export const GATEWAY_SERVICE_ID = "poros-gateway";

export function resolveGatewayIdentity(
  env: BuildIdentityEnv,
): ServiceIdentityFields {
  return resolveServiceIdentity(env, {
    service: GATEWAY_SERVICE_ID,
    appVersion: GATEWAY_APP_VERSION,
  });
}
