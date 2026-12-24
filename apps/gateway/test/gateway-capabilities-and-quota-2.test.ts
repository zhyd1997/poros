import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";
import {
  ACTIVE_TOKEN,
  FIXED_NOW,
  buildTestPrincipals,
} from "./gateway-helpers.js";

describe("Gateway capabilities, quota, and request hardening (2)", () => {
  it("P1/P2: rejects duplicate token digests, enforces exact expiry/revocation boundaries, and validates cursors/units before quota", async () => {
    const { parsePrincipalsConfig, verifyBearerToken } =
      await import("../src/auth/principals.js");

    const dupToken = "pgw_duplicate_digest_token_0123456789";
    const dupDigest = await sha256Hex(dupToken);

    // Duplicate tokenSha256 across different principal IDs must be rejected
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify({
          schemaVersion: 1,
          principals: [
            {
              id: "p1",
              enabled: true,
              tokenSha256: dupDigest,
              allowedProviders: ["mock"],
              allowedOperations: ["search"],
              rateLimitTier: "restricted",
              dailyQuotaUnits: 10,
            },
            {
              id: "p2",
              enabled: true,
              tokenSha256: dupDigest,
              allowedProviders: ["exa"],
              allowedOperations: ["search", "expand"],
              rateLimitTier: "standard",
              dailyQuotaUnits: 1000,
            },
          ],
        }),
      ),
    ).toThrow(/policy validation/i);

    // Duplicate principal ID must be rejected
    const otherDigest = await sha256Hex("pgw_other_unique_token_0123456789abc");
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify({
          schemaVersion: 1,
          principals: [
            {
              id: "same-id",
              enabled: true,
              tokenSha256: dupDigest,
              allowedProviders: ["mock"],
              allowedOperations: ["search"],
              rateLimitTier: "standard",
              dailyQuotaUnits: 10,
            },
            {
              id: "same-id",
              enabled: true,
              tokenSha256: otherDigest,
              allowedProviders: ["mock"],
              allowedOperations: ["search"],
              rateLimitTier: "standard",
              dailyQuotaUnits: 10,
            },
          ],
        }),
      ),
    ).toThrow(/policy validation/i);

    // Exact expiry and revocation boundary tests (1ms before vs exact timestamp)
    const boundaryToken = "pgw_boundary_token_0123456789abcdefgh";
    const rotatedToken = "pgw_rotated_new_token_0123456789abcde";
    const boundaryConfig: PrincipalsConfig = {
      schemaVersion: 1,
      principals: [
        {
          id: "expiring-principal",
          enabled: true,
          tokenSha256: await sha256Hex(boundaryToken),
          expiresAt: "2026-12-06T12:00:00.000Z",
          allowedProviders: ["exa"],
          allowedOperations: ["search"],
          rateLimitTier: "standard",
          dailyQuotaUnits: 10,
        },
        {
          id: "revoking-principal",
          enabled: true,
          tokenSha256: await sha256Hex(rotatedToken),
          revokedAt: "2026-12-06T12:00:00.000Z",
          allowedProviders: ["exa"],
          allowedOperations: ["search"],
          rateLimitTier: "standard",
          dailyQuotaUnits: 10,
        },
      ],
    };

    const oneMsBefore = new Date("2026-12-06T11:59:59.999Z");
    const exactBoundary = new Date("2026-12-06T12:00:00.000Z");

    expect(
      (
        await verifyBearerToken(
          "Bearer " + boundaryToken,
          boundaryConfig,
          oneMsBefore,
        )
      ).ok,
    ).toBe(true);
    const expiredAtBoundary = await verifyBearerToken(
      "Bearer " + boundaryToken,
      boundaryConfig,
      exactBoundary,
    );
    expect(expiredAtBoundary.ok).toBe(false);
    if (!expiredAtBoundary.ok) expect(expiredAtBoundary.reason).toBe("expired");

    expect(
      (
        await verifyBearerToken(
          "Bearer " + rotatedToken,
          boundaryConfig,
          oneMsBefore,
        )
      ).ok,
    ).toBe(true);
    const revokedAtBoundary = await verifyBearerToken(
      "Bearer " + rotatedToken,
      boundaryConfig,
      exactBoundary,
    );
    expect(revokedAtBoundary.ok).toBe(false);
    if (!revokedAtBoundary.ok) expect(revokedAtBoundary.reason).toBe("revoked");

    // Invalid cursors, invalid execution unit scopes, and oversized option arrays are rejected BEFORE quota reservation
    let quotaCalls = 0;
    let secretCalls = 0;
    const validationApp = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      credentialResolver: {
        async resolve() {
          secretCalls++;
          return { kind: "api-key", values: { EXA_API_KEY: "unused-1234" } };
        },
      },
      quotaService: {
        async reserve() {
          quotaCalls++;
          throw new Error("Quota should not be called on invalid input");
        },
        async markOutcome() {},
      },
      logSink: () => {},
    });

    const invalidInputs = [
      // Cursor on non-paginated Exa
      {
        provider: "exa",
        body: {
          operation: "search",
          input: { query: { text: "React" }, cursor: "not-allowed" },
        },
      },
      // Unit scope outside configured scopes
      {
        provider: "exa",
        body: {
          operation: "search",
          input: {
            query: { text: "React" },
            unit: { id: "u0", group: "web" },
            options: { scopeStrategy: "per-scope", scopes: ["ats"] },
          },
        },
      },
      // Unit group on non-scoped provider
      {
        provider: "jobspipe",
        body: {
          operation: "search",
          input: {
            query: { text: "React" },
            unit: { id: "u0", group: "ats" },
          },
        },
      },
      // Invalid Greenhouse board cursor
      {
        provider: "greenhouse",
        body: {
          operation: "search",
          input: {
            query: { text: "React" },
            cursor: "otherboard:12",
            options: { boards: ["acme"] },
          },
        },
      },
      // Too many sources on jobspipe
      {
        provider: "jobspipe",
        body: {
          operation: "search",
          input: {
            query: { text: "React" },
            options: {
              sources: Array.from({ length: 21 }, (_, i) => `src${i}`),
            },
          },
        },
      },
    ];

    for (const testCase of invalidInputs) {
      const res = await validationApp.fetch(
        new Request(
          `https://gateway.test/v1/providers/${testCase.provider}/execute`,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + ACTIVE_TOKEN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(testCase.body),
          },
        ),
        env,
      );
      expect(res.status).toBe(400);
    }
    expect(secretCalls).toBe(0);
    expect(quotaCalls).toBe(0);
  });
});
