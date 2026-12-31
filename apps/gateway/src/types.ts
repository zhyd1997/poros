import type {
  AuthenticatedPrincipal,
  PrincipalsConfig,
} from "./auth/principals.js";
import type { GatewayRuntimeConfig } from "./config.js";
import type { GatewayCredentialResolver } from "./credentials/resolver.js";
import type { GatewayLogSink } from "./observability/logger.js";

import type { QuotaService } from "./quota/service.js";

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface GatewayRuntimeDeps {
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  readonly logSink?: GatewayLogSink;
  readonly credentialResolver?: GatewayCredentialResolver;
  readonly quotaService?: QuotaService;
  readonly principalsConfig?: PrincipalsConfig;
  readonly runtimeConfig?: GatewayRuntimeConfig;
}

export interface GatewayVariables {
  requestId: string;
  correlationId?: string;
  startedAtMs: number;
  runtimeConfig: GatewayRuntimeConfig;
  principal?: AuthenticatedPrincipal;
  delegation?: { body: string; exp: number };
  rawToken?: string;
}

export interface GatewayAppEnv {
  Bindings: CloudflareBindings & {
    GATEWAY_DELEGATION_KEYS?: string;
    GATEWAY_DELEGATION_ISSUER?: string;
    GATEWAY_DELEGATION_AUDIENCE?: string;
    GATEWAY_PRINCIPALS_JSON?: string;
    GATEWAY_LLM_POLICY_JSON?: string;
    GATEWAY_PROVIDER_TIMEOUTS_JSON?: string;
    POROS_VERSION?: string;
    POROS_GIT_SHA?: string;
    POROS_BUILD_ID?: string;
    POROS_SERVICE?: string;
    POROS_LOG_LEVEL?: string;
    CF_VERSION_METADATA?: {
      id: string;
      tag?: string;
      timestamp?: string;
    };
  };
  Variables: GatewayVariables;
}
