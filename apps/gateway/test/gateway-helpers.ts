import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";

export const ACTIVE_TOKEN = "pgw_active_agent_token_0123456789abcdef";
export const RESTRICTED_TOKEN = "pgw_restricted_token_0123456789abcdef";
export const REVOKED_TOKEN = "pgw_revoked_agent_token_0123456789abc";
export const EXPIRED_TOKEN = "pgw_expired_agent_token_0123456789abc";
export const DISABLED_TOKEN = "pgw_disabled_agent_token_0123456789ab";
export const FIXED_NOW = () => new Date("2026-12-06T12:00:00Z");

export async function buildTestPrincipals(): Promise<PrincipalsConfig> {
  return {
    schemaVersion: 1,
    principals: [
      {
        id: "agent-full",
        enabled: true,
        tokenSha256: await sha256Hex(ACTIVE_TOKEN),
        allowedProviders: [
          "exa",
          "greenhouse",
          "jobspipe",
          "serpapi",
          "hiringcafe",
          "mock",
          "openai-compatible",
        ],
        allowedOperations: ["search", "expand"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 100,
      },
      {
        id: "agent-greenhouse-only",
        enabled: true,
        tokenSha256: await sha256Hex(RESTRICTED_TOKEN),
        allowedProviders: ["greenhouse"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
      {
        id: "agent-revoked",
        enabled: true,
        tokenSha256: await sha256Hex(REVOKED_TOKEN),
        revokedAt: "2026-12-01T00:00:00Z",
        allowedProviders: ["exa"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
      {
        id: "agent-expired",
        enabled: true,
        tokenSha256: await sha256Hex(EXPIRED_TOKEN),
        expiresAt: "2026-12-05T00:00:00Z",
        allowedProviders: ["exa"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
      {
        id: "agent-disabled",
        enabled: false,
        tokenSha256: await sha256Hex(DISABLED_TOKEN),
        allowedProviders: ["exa"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
    ],
  };
}
