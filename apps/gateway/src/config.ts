import {
  GATEWAY_LIMITS,
  gatewayOperationSchema,
  gatewayProviderIdSchema,
  type GatewayOperation,
} from "@workspace/gateway-contracts";
import { z } from "zod";

const llmPolicySchema = z.strictObject({
  enabled: z.boolean().default(false),
  baseUrl: z
    .string()
    .url()
    .refine((value) => {
      const parsed = new URL(value);
      return (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.search &&
        !parsed.hash
      );
    }, "LLM baseUrl must be a clean HTTPS URL"),
  allowedModels: z.array(z.string().trim().min(1).max(128)).min(1).max(20),
  maxTokens: z.int().min(16).max(512).default(200),
  maxQueries: z.int().min(1).max(2).default(2),
});
export type GatewayLlmPolicy = z.infer<typeof llmPolicySchema>;

const providerQuotasSchema = z.record(
  gatewayProviderIdSchema,
  z.int().positive().max(10_000_000),
);

const providerTimeoutsSchema = z.record(
  gatewayProviderIdSchema,
  z.int().min(500).max(GATEWAY_LIMITS.maxProviderTimeoutMs),
);

const operationQuotaUnitsSchema = z.partialRecord(
  gatewayOperationSchema,
  z.int().positive().max(100),
);

export interface GatewayRuntimeConfig {
  readonly envName: "local" | "staging" | "production" | "test";
  readonly enableMockProvider: boolean;
  readonly maxTimeoutMs: number;
  readonly providerTimeouts?: Readonly<Record<string, number>>;
  readonly defaultProviderDailyQuota: number;
  readonly providerDailyQuotas: Readonly<Record<string, number>>;
  readonly operationQuotaUnits: Readonly<
    Partial<Record<GatewayOperation, number>>
  >;
  readonly llmPolicy: GatewayLlmPolicy | null;
}

function parseJsonVar<T>(
  raw: string | undefined,
  schema: z.ZodType<T>,
  fallback: T,
): T {
  if (!raw || !raw.trim()) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid Gateway JSON configuration");
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error("Gateway configuration failed schema validation");
  }
  return result.data;
}

function parsePositiveIntVar(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw || !raw.trim()) return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error("Invalid Gateway numeric configuration");
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("Gateway numeric configuration out of bounds");
  }
  return value;
}

export interface GatewayConfigVars {
  GATEWAY_ENV?: string;
  GATEWAY_ENABLE_MOCK_PROVIDER?: string;
  GATEWAY_MAX_TIMEOUT_MS?: string;
  GATEWAY_PROVIDER_TIMEOUTS_JSON?: string;
  GATEWAY_DEFAULT_PROVIDER_DAILY_QUOTA?: string;
  GATEWAY_PROVIDER_DAILY_QUOTAS_JSON?: string;
  GATEWAY_OPERATION_QUOTA_UNITS_JSON?: string;
  GATEWAY_LLM_POLICY_JSON?: string;
}

export function loadGatewayRuntimeConfig(
  vars: GatewayConfigVars,
): GatewayRuntimeConfig {
  const rawEnv = (vars.GATEWAY_ENV ?? "local").trim().toLowerCase();
  const envName =
    rawEnv === "production" ||
    rawEnv === "staging" ||
    rawEnv === "test" ||
    rawEnv === "local"
      ? rawEnv
      : "production";

  // Never permit the mock fixture provider in production even if misconfigured.
  const enableMockProvider =
    envName !== "production" &&
    vars.GATEWAY_ENABLE_MOCK_PROVIDER?.trim().toLowerCase() === "true";

  const maxTimeoutMs = parsePositiveIntVar(
    vars.GATEWAY_MAX_TIMEOUT_MS,
    GATEWAY_LIMITS.maxTimeoutMs,
    500,
    GATEWAY_LIMITS.maxTimeoutMs,
  );

  const providerTimeouts = parseJsonVar(
    vars.GATEWAY_PROVIDER_TIMEOUTS_JSON,
    providerTimeoutsSchema,
    {},
  );

  const defaultProviderDailyQuota = parsePositiveIntVar(
    vars.GATEWAY_DEFAULT_PROVIDER_DAILY_QUOTA,
    5000,
    1,
    10_000_000,
  );

  const providerDailyQuotas = parseJsonVar(
    vars.GATEWAY_PROVIDER_DAILY_QUOTAS_JSON,
    providerQuotasSchema,
    {},
  );

  const operationQuotaUnits = parseJsonVar(
    vars.GATEWAY_OPERATION_QUOTA_UNITS_JSON,
    operationQuotaUnitsSchema,
    { search: 1, expand: 2 },
  );

  const llmPolicy = vars.GATEWAY_LLM_POLICY_JSON?.trim()
    ? parseJsonVar(vars.GATEWAY_LLM_POLICY_JSON, llmPolicySchema, null)
    : null;

  return {
    envName,
    enableMockProvider,
    maxTimeoutMs,
    providerTimeouts,
    defaultProviderDailyQuota,
    providerDailyQuotas,
    operationQuotaUnits,
    llmPolicy: llmPolicy?.enabled ? llmPolicy : null,
  };
}

export function providerMaxTimeoutFor(
  config: GatewayRuntimeConfig,
  providerId: string,
): number {
  if (
    config.providerTimeouts &&
    Object.hasOwn(config.providerTimeouts, providerId)
  ) {
    return config.providerTimeouts[providerId]!;
  }
  return config.maxTimeoutMs;
}

export function quotaUnitsForOperation(
  config: GatewayRuntimeConfig,
  operation: GatewayOperation,
): number {
  return (
    config.operationQuotaUnits[operation] ?? (operation === "expand" ? 2 : 1)
  );
}

export function providerDailyQuotaFor(
  config: GatewayRuntimeConfig,
  providerId: string,
): number {
  return (
    config.providerDailyQuotas[providerId] ?? config.defaultProviderDailyQuota
  );
}
