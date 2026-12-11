import { executionProfileSchema, type ExecutionProfile } from "@workspace/core";
import {
  GATEWAY_LIMITS,
  gatewayOperationSchema,
  gatewayProviderIdSchema,
  type GatewayOperation,
} from "@workspace/gateway-contracts";
import { z } from "zod";

const sha256HexSchema = z
  .string()
  .regex(
    /^[0-9a-f]{64}$/,
    "tokenSha256 must be a 64-character lowercase hex SHA-256 digest",
  );

const isoTimestampSchema = z.iso.datetime({ offset: true });

export const principalPolicySchema = z.strictObject({
  id: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
    .max(64),
  enabled: z.boolean().default(true),
  tokenSha256: sha256HexSchema,
  expiresAt: isoTimestampSchema.nullable().optional(),
  revokedAt: isoTimestampSchema.nullable().optional(),
  allowedProfiles: executionProfileSchema.array().max(3).optional(),
  allowedProviders: z.array(gatewayProviderIdSchema).max(64),
  allowedOperations: z.array(gatewayOperationSchema).min(1).max(8),
  rateLimitTier: z.enum(["standard", "restricted"]).default("standard"),
  dailyQuotaUnits: z.int().positive().max(10_000_000),
  providerDailyQuotaOverrides: z
    .record(gatewayProviderIdSchema, z.int().positive().max(10_000_000))
    .optional(),
});

export type PrincipalPolicy = z.infer<typeof principalPolicySchema>;

export const principalsConfigSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    principals: z.array(principalPolicySchema).max(500),
  })
  .refine(
    ({ principals }) =>
      new Set(principals.map((p) => p.id)).size === principals.length,
    "Principal IDs must be unique",
  )
  .refine(
    ({ principals }) =>
      new Set(principals.map((p) => p.tokenSha256)).size === principals.length,
    "Principal token digests must be unique",
  );

export type PrincipalsConfig = z.infer<typeof principalsConfigSchema>;

export interface AuthenticatedPrincipal {
  readonly id: string;
  readonly allowedProfiles?: readonly ExecutionProfile[];
  readonly allowedProviders: readonly string[];
  readonly allowedOperations: readonly GatewayOperation[];
  readonly rateLimitTier: "standard" | "restricted";
  readonly dailyQuotaUnits: number;
  readonly providerDailyQuotaOverrides: Readonly<Record<string, number>>;
}

export type AuthVerificationResult =
  | { readonly ok: true; readonly principal: AuthenticatedPrincipal }
  | {
      readonly ok: false;
      readonly reason:
        | "missing-header"
        | "malformed-header"
        | "invalid-token"
        | "disabled"
        | "revoked"
        | "expired";
    };

const BEARER_HEADER_PATTERN = /^Bearer\s+([!-~]{8,512})$/;

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function timingSafeEqual32(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== 32 || b.byteLength !== 32) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: BufferSource, right: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export async function sha256Bytes(value: string): Promise<Uint8Array> {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return new Uint8Array(digest);
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = await sha256Bytes(value);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function validatePrincipalsConfig(raw: unknown): PrincipalsConfig {
  const validated = principalsConfigSchema.safeParse(raw);
  if (!validated.success) {
    throw new Error("GATEWAY_PRINCIPALS_JSON failed policy validation");
  }
  return validated.data;
}

export function parsePrincipalsConfig(
  rawJson: string | undefined,
): PrincipalsConfig {
  if (!rawJson || !rawJson.trim()) {
    throw new Error("GATEWAY_PRINCIPALS_JSON is not configured");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("GATEWAY_PRINCIPALS_JSON is not valid JSON");
  }
  return validatePrincipalsConfig(parsed);
}

export function extractBearerToken(
  authorizationHeader: string | undefined | null,
): { token: string } | { error: "missing-header" | "malformed-header" } {
  if (!authorizationHeader) {
    return { error: "missing-header" };
  }
  if (authorizationHeader.length > GATEWAY_LIMITS.maxAuthorizationHeaderBytes) {
    return { error: "malformed-header" };
  }
  const match = BEARER_HEADER_PATTERN.exec(authorizationHeader.trim());
  if (!match || !match[1]) {
    return { error: "malformed-header" };
  }
  return { token: match[1] };
}

/**
 * Verify a Bearer token against all configured principal digests in constant time
 * (scanning every principal without early exit) and enforce enabled/revoked/expiry policy.
 */
export async function verifyBearerToken(
  authorizationHeader: string | undefined | null,
  config: PrincipalsConfig,
  now: Date,
): Promise<AuthVerificationResult> {
  const extracted = extractBearerToken(authorizationHeader);
  if ("error" in extracted) {
    return { ok: false, reason: extracted.error };
  }

  const presentedDigest = await sha256Bytes(extracted.token);
  let matched: PrincipalPolicy | null = null;
  let matchCount = 0;

  for (const candidate of config.principals) {
    const expectedDigest = hexToBytes(candidate.tokenSha256);
    if (timingSafeEqual32(presentedDigest, expectedDigest)) {
      matched = candidate;
      matchCount++;
    }
  }

  if (!matched || matchCount !== 1) {
    return { ok: false, reason: "invalid-token" };
  }
  return authorizePrincipal(matched, now);
}

export function authorizePrincipal(
  matched: PrincipalPolicy | undefined,
  now: Date,
): AuthVerificationResult {
  if (!matched) return { ok: false, reason: "invalid-token" };
  if (!matched.enabled) {
    return { ok: false, reason: "disabled" };
  }
  const nowMs = now.getTime();
  if (matched.revokedAt && Date.parse(matched.revokedAt) <= nowMs) {
    return { ok: false, reason: "revoked" };
  }
  if (matched.expiresAt && Date.parse(matched.expiresAt) <= nowMs) {
    return { ok: false, reason: "expired" };
  }

  return {
    ok: true,
    principal: {
      id: matched.id,
      allowedProfiles: matched.allowedProfiles ?? ["quick", "standard"],
      allowedProviders: [...new Set(matched.allowedProviders)],
      allowedOperations: [...new Set(matched.allowedOperations)],
      rateLimitTier: matched.rateLimitTier,
      dailyQuotaUnits: matched.dailyQuotaUnits,
      providerDailyQuotaOverrides: {
        ...matched.providerDailyQuotaOverrides,
      },
    },
  };
}
