import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";

const SERP_PRINCIPAL_TOKEN = "pgw_v033_serp_token_0123456789abcdef";
const JOBO_ONLY_TOKEN = "pgw_v033_jobo_token_0123456789abcdef";

async function buildPrincipals(): Promise<PrincipalsConfig> {
  return {
    schemaVersion: 1,
    principals: [
      {
        id: "agent-serp",
        enabled: true,
        tokenSha256: await sha256Hex(SERP_PRINCIPAL_TOKEN),
        allowedProviders: ["serpapi", "jobo"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 100,
      },
      {
        id: "agent-jobo-only",
        enabled: true,
        tokenSha256: await sha256Hex(JOBO_ONLY_TOKEN),
        allowedProviders: ["jobo"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 100,
      },
    ],
  };
}

describe("Poros Gateway v0.3.3 per-provider timeouts and sanitized diagnostics", () => {
  it("exposes principal-scoped providerMaxTimeoutMs in /v1/capabilities, clamps caller timeoutMs, and emits sanitized timeoutStage & upstreamDurationMs", async () => {
    const logs: Record<string, unknown>[] = [];
    const serpSecret = "serp_secret_must_never_appear_12345";
    const app = createGatewayApp({
      principalsConfig: await buildPrincipals(),
      credentialResolver: createStaticCredentialResolver({
        serpapi: { kind: "api-key", values: { SERPAPI_API_KEY: serpSecret } },
        jobo: { kind: "api-key", values: { JOBO_API_KEY: "jobo_secret_123" } },
      }),
      fetch: async (input, init) => {
        const url = String(input);
        if (url.includes("timeout-trigger")) {
          return await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return new Response(
          JSON.stringify({
            jobs_results: [
              {
                title: "Remote Staff Engineer",
                company_name: "Acme",
                location: "Anywhere",
                description: "Remote role.",
                detected_extensions: { posted_at: "14 hours ago" },
                apply_options: [
                  { title: "Apply", link: "https://jobs.example.com/1" },
                ],
                job_id: "s-1",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      logSink: (_level, line) => {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      },
    });

    const workerEnv = {
      ...env,
      GATEWAY_MAX_TIMEOUT_MS: "10000",
      GATEWAY_PROVIDER_TIMEOUTS_JSON: JSON.stringify({ serpapi: 20000 }),
    };

    // 1. Principal authorized for serpapi sees serpapi: 20000 in /v1/capabilities
    const capSerp = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: `Bearer ${SERP_PRINCIPAL_TOKEN}` },
      }),
      workerEnv,
    );
    expect(capSerp.status).toBe(200);
    const capSerpBody = (await capSerp.json()) as {
      limits: {
        maxTimeoutMs: number;
        providerMaxTimeoutMs?: Record<string, number>;
      };
    };
    expect(capSerpBody.limits.maxTimeoutMs).toBe(10000);
    expect(capSerpBody.limits.providerMaxTimeoutMs).toEqual({ serpapi: 20000 });

    // 2. Principal NOT authorized for serpapi does not receive serpapi override
    const capJobo = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: `Bearer ${JOBO_ONLY_TOKEN}` },
      }),
      workerEnv,
    );
    expect(capJobo.status).toBe(200);
    const capJoboBody = (await capJobo.json()) as {
      limits: { providerMaxTimeoutMs?: Record<string, number> };
    };
    expect(capJoboBody.limits.providerMaxTimeoutMs).toBeUndefined();

    // 3. Successful execute records clamped timeoutMs & upstreamDurationMs in metadata and logs
    const okRes = await app.fetch(
      new Request("https://gateway.test/v1/providers/serpapi/execute", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${SERP_PRINCIPAL_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: "Staff Engineer" },
            limit: 5,
            timeoutMs: 25000, // exceeds 20000 ceiling -> clamped to 20000
          },
        }),
      }),
      workerEnv,
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      metadata: { timeoutMs?: number; upstreamDurationMs?: number };
    };
    expect(okBody.metadata.timeoutMs).toBe(20000);
    expect(typeof okBody.metadata.upstreamDurationMs).toBe("number");

    // 4. Caller-tightened timeoutMs (120ms) aborts slow upstream and returns sanitized PROVIDER_TIMEOUT + timeoutStage
    const timeoutRes = await app.fetch(
      new Request("https://gateway.test/v1/providers/serpapi/execute", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${SERP_PRINCIPAL_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: "timeout-trigger" },
            limit: 5,
            timeoutMs: 120,
          },
        }),
      }),
      workerEnv,
    );
    expect(timeoutRes.status).toBe(504);
    const timeoutText = await timeoutRes.text();
    expect(timeoutText.includes(serpSecret)).toBe(false);
    const timeoutBody = JSON.parse(timeoutText) as {
      error: { code: string; timeoutStage?: string };
    };
    expect(timeoutBody.error.code).toBe("PROVIDER_TIMEOUT");
    expect(timeoutBody.error.timeoutStage).toBe("upstream_provider");

    // Structured logs include timeoutStage and timeoutMs without leaking secrets
    const allLogs = JSON.stringify(logs);
    expect(allLogs.includes(serpSecret)).toBe(false);
    expect(
      logs.some(
        (entry) =>
          entry.event === "gateway.execute.upstream_error" &&
          entry.timeoutStage === "upstream_provider" &&
          entry.timeoutMs === 120,
      ),
    ).toBe(true);
  });
});
