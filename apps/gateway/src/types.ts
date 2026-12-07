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
  startedAtMs: number;
  runtimeConfig: GatewayRuntimeConfig;
  principal?: AuthenticatedPrincipal;
  rawToken?: string;
}

export interface GatewayAppEnv {
  Bindings: CloudflareBindings & {
    GATEWAY_PRINCIPALS_JSON?: string;
    GATEWAY_LLM_POLICY_JSON?: string;
    GATEWAY_PROVIDER_TIMEOUTS_JSON?: string;
  };
  Variables: GatewayVariables;
}
