import { GATEWAY_CONTRACT_VERSION } from "./compatibility.js";
import type { ServiceIdentityFields } from "./schemas.js";

const GIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

export interface BuildIdentityEnv {
  readonly POROS_VERSION?: string;
  readonly POROS_GIT_SHA?: string;
  readonly POROS_BUILD_ID?: string;
  readonly POROS_SERVICE?: string;
  readonly CF_VERSION_METADATA?: {
    readonly id?: string;
    readonly tag?: string;
    readonly timestamp?: string;
  };
}

/**
 * Collect safe, bounded deployment identity from Worker bindings / vars.
 * Omits fields that are absent rather than inventing values.
 */
export function resolveServiceIdentity(
  env: BuildIdentityEnv,
  defaults: {
    readonly service: string;
    readonly appVersion: string;
  },
): ServiceIdentityFields {
  const identity: ServiceIdentityFields = {
    service:
      typeof env.POROS_SERVICE === "string" && env.POROS_SERVICE.trim()
        ? env.POROS_SERVICE.trim().slice(0, 64)
        : defaults.service,
    appVersion:
      typeof env.POROS_VERSION === "string" && env.POROS_VERSION.trim()
        ? env.POROS_VERSION.trim().slice(0, 32)
        : defaults.appVersion,
    contractVersion: GATEWAY_CONTRACT_VERSION,
  };

  if (
    typeof env.POROS_GIT_SHA === "string" &&
    GIT_SHA_PATTERN.test(env.POROS_GIT_SHA.trim())
  ) {
    identity.gitSha = env.POROS_GIT_SHA.trim().toLowerCase();
  }

  if (typeof env.POROS_BUILD_ID === "string" && env.POROS_BUILD_ID.trim()) {
    identity.buildId = env.POROS_BUILD_ID.trim().slice(0, 128);
  }

  const workerVersionId = env.CF_VERSION_METADATA?.id;
  if (typeof workerVersionId === "string" && workerVersionId.trim()) {
    identity.workerVersionId = workerVersionId.trim().slice(0, 128);
  }

  return identity;
}
