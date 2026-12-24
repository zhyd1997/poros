import { adminSecretsStore } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import {
  ACTIVE_TOKEN,
  FIXED_NOW,
  buildTestPrincipals,
} from "./gateway-helpers.js";

describe("Gateway secrets, upstream errors, and LLM policy", () => {
  it("resolves Secrets Store bindings on demand, supports secret rotation, redacts echoed secrets, and never logs queries or keys", async () => {
    using exaSecretAdmin = adminSecretsStore(env.SECRET_EXA_API_KEY);
    const initialSecret = "exa_live_placeholder_v1_secret";
    const rotatedSecret = "exa_live_placeholder_v2_secret";
    const secretId = await exaSecretAdmin.create(initialSecret);

    const seenKeys: string[] = [];
    const logs: string[] = [];
    const sensitiveQuery = "Private Candidate PII React Engineer";

    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      fetch: async (url, init) => {
        expect(String(url)).toBe("https://api.exa.ai/search");
        const headers = new Headers(init?.headers);
        const key = headers.get("x-api-key") ?? "";
        seenKeys.push(key);
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Senior React Engineer",
                url: "https://boards.greenhouse.io/acme/jobs/101",
                text:
                  "Remote TypeScript React role. Long suffix: " +
                  "x".repeat(2200) +
                  " HiddenSkillWebGPU",
              },
              {
                title: "Leaked " + key,
                url: "https://boards.greenhouse.io/acme/jobs/102",
                text: "Contains secret " + key,
              },
            ],
            costDollars: { total: 0.005 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      logSink: (_level, line) => logs.push(line),
    });

    // First call uses initialSecret from local Secrets Store
    const res1 = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: sensitiveQuery, filters: {} },
            limit: 10,
            unit: { id: "u-ats", group: "ats" },
            options: { scopeStrategy: "per-scope", scopes: ["ats"] },
          },
        }),
      }),
      env,
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      provider: string;
      data: {
        opportunities: { title: string }[];
        searchableContents?: Record<string, string>;
        errors: { code: string }[];
      };
      metadata: { quotaUnits: number };
    };
    expect(body1.provider).toBe("exa");
    expect(body1.metadata.quotaUnits).toBe(1);
    // The leaking opportunity was dropped; clean opportunity retained with searchableContents
    expect(body1.data.opportunities).toHaveLength(1);
    expect(body1.data.opportunities[0]?.title).toBe("Senior React Engineer");
    expect(body1.data.searchableContents?.["0"]).toContain("HiddenSkillWebGPU");
    expect(JSON.stringify(body1)).not.toContain(initialSecret);
    expect(JSON.stringify(body1)).not.toContain(ACTIVE_TOKEN);

    // Rotate secret in Secrets Store -> next call immediately picks up rotatedSecret
    await exaSecretAdmin.update(rotatedSecret, secretId);
    const res2 = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: sensitiveQuery, filters: {} }, limit: 10 },
        }),
      }),
      env,
    );
    expect(res2.status).toBe(200);
    expect(seenKeys).toEqual([initialSecret, rotatedSecret]);

    // Verify structured logs contain zero secrets and zero search query text
    expect(logs.length).toBeGreaterThanOrEqual(2);
    for (const line of logs) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(parsed.requestId).toBeTruthy();
      expect(parsed.principalId).toBe("agent-full");
      expect(line).not.toContain(initialSecret);
      expect(line).not.toContain(rotatedSecret);
      expect(line).not.toContain(ACTIVE_TOKEN);
      expect(line).not.toContain(sensitiveQuery);
    }

    // Missing secret fails safely without leaking binding names
    await exaSecretAdmin.delete(secretId);
    const resMissing = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(resMissing.status).toBe(503);
    const missingText = await resMissing.text();
    expect(missingText).not.toContain("SECRET_EXA_API_KEY");
    expect(missingText).not.toContain("POROS_EXA_API_KEY");
  });
});
