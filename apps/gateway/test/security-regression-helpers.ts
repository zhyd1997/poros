import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";

export const ACTIVE_TOKEN = "pgw_sec_reg_active_token_0123456789abcdef";
export const REVOKED_TOKEN = "pgw_sec_reg_revoked_token_0123456789abcde";
export const EXPIRED_TOKEN = "pgw_sec_reg_expired_token_0123456789abcde";
export const RESTRICTED_TOKEN = "pgw_sec_reg_restricted_token_0123456789ab";
export const FIXED_NOW = () => new Date("2026-12-10T12:00:00Z");

export async function makeSigningKeys() {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const privateJwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.privateKey,
  )) as JsonWebKey;
  const publicJwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as JsonWebKey;
  return { privateJwk, publicJwk };
}

export async function buildPrincipals(): Promise<PrincipalsConfig> {
  return {
    schemaVersion: 1,
    principals: [
      {
        id: "sec-agent-full",
        enabled: true,
        tokenSha256: await sha256Hex(ACTIVE_TOKEN),
        allowedProviders: ["mock", "exa"],
        allowedOperations: ["search"],
        allowedProfiles: ["quick", "standard"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 2,
      },
      {
        id: "sec-agent-restricted",
        enabled: true,
        tokenSha256: await sha256Hex(RESTRICTED_TOKEN),
        allowedProviders: ["mock"],
        allowedOperations: ["search"],
        rateLimitTier: "restricted",
        dailyQuotaUnits: 1,
      },
      {
        id: "sec-agent-revoked",
        enabled: true,
        tokenSha256: await sha256Hex(REVOKED_TOKEN),
        revokedAt: "2026-12-09T00:00:00Z",
        allowedProviders: ["mock"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 10,
      },
      {
        id: "sec-agent-expired",
        enabled: true,
        tokenSha256: await sha256Hex(EXPIRED_TOKEN),
        expiresAt: "2026-12-09T23:59:59Z",
        allowedProviders: ["mock"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 10,
      },
    ],
  };
}
