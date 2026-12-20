import {
  resolveServiceIdentity,
  type BuildIdentityEnv,
  type ServiceIdentityFields,
} from "@workspace/gateway-contracts";

/** Fallback app version when POROS_VERSION var is unset (kept in sync with package.json). */
const MCP_APP_VERSION = "0.5.3";
const MCP_SERVICE_ID = "poros-mcp";

export function resolveMcpIdentity(
  env: BuildIdentityEnv,
): ServiceIdentityFields {
  return resolveServiceIdentity(env, {
    service: MCP_SERVICE_ID,
    appVersion: MCP_APP_VERSION,
  });
}
