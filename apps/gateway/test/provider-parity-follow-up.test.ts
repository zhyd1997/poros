import { expect, it } from "vitest";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { createGatewaySearchProvider } from "@workspace/gateway-client";
import { createExaProvider } from "@workspace/providers";
import {
  GATEWAY_TOKEN,
  FIXED_TIME,
  DIRECT_ENV,
  createInstantClock,
  normalizeResultForParity,
  createTestGatewayClient,
  jsonRes,
} from "./provider-parity-helpers.js";

it("runs Exa follow-ups through Gateway authorization and reserves quota for every seed, subpage and summary", async () => {
  const seed = "https://boards.greenhouse.io/example";
  const job = seed + "/jobs/123";
  const options = {
    discovery: { enabled: true, subpages: 2 },
    enrichment: { enabled: true },
  };
  let requests = 0;
  const upstreamFetch = (async (_url: string, init: RequestInit) => {
    requests++;
    const body = JSON.parse(String(init.body));
    if (body.query)
      return jsonRes({ results: [{ title: "Careers", url: seed }] });
    const url = body.urls[0];
    return jsonRes({
      statuses: [{ id: url, status: "success" }],
      results: [
        body.summary
          ? { url, summary: JSON.stringify({ remoteEligible: true }) }
          : { url, subpages: [{ url: job, title: "Frontend Engineer" }] },
      ],
    });
  }) as typeof fetch;
  const direct = createExaProvider(options, {
    fetch: upstreamFetch,
    resolveCredential: () => DIRECT_ENV.EXA_API_KEY,
    now: () => FIXED_TIME,
  });
  const execute = (provider: typeof direct) => {
    const registry = new ProviderRegistry();
    registry.register(provider);
    return new SearchEngine(registry, createInstantClock()).search(
      { query: "Frontend Engineer" },
      { providers: ["exa"], policy: { timeoutMs: 5000 } },
    );
  };
  const expected = await execute(direct);
  expect(requests).toBe(3);
  expect(expected.opportunities[0]?.job.remoteEligible).toBe(true);
  for (const dailyQuotaUnits of [6, 5, 1]) {
    requests = 0;
    const client = await createTestGatewayClient({
      upstreamFetch,
      dailyQuotaUnits,
    });
    const result = await execute(
      createGatewaySearchProvider({ ...direct, client, options }),
    );
    if (dailyQuotaUnits === 6) {
      expect(normalizeResultForParity(result)).toEqual(
        normalizeResultForParity(expected),
      );
    } else {
      expect(result.metadata.status).toBe("partial");
      expect(result.errors[0]?.code).toBe("rate-limited");
      expect(result.opportunities).toHaveLength(dailyQuotaUnits === 5 ? 1 : 0);
    }
    expect(requests).toBe(
      dailyQuotaUnits === 6 ? 3 : dailyQuotaUnits === 5 ? 2 : 1,
    );
    expect(result.metadata.usage.requests).toBe(requests);
  }
  const client = await createTestGatewayClient({ upstreamFetch });
  requests = 0;
  for (const url of [
    "https://127.0.0.1/jobs",
    "https://example.com/jobs?token=secret",
    "https://example.com/jobs/" + GATEWAY_TOKEN,
    "https://example.com/jobs/" + DIRECT_ENV.EXA_API_KEY,
  ]) {
    await expect(
      client.executeSearch("exa", {
        operation: "search",
        input: {
          query: { text: "enrichment", filters: {} },
          cursor: null,
          limit: 1,
          options,
          followUp: { kind: "enrichment", urls: [url] },
        },
      }),
    ).rejects.toThrow();
  }
  const denied = await createTestGatewayClient({
    upstreamFetch,
    allowedProviders: ["mock"],
  });
  await expect(
    denied.executeSearch("exa", {
      operation: "search",
      input: {
        query: { text: "enrichment", filters: {} },
        cursor: null,
        limit: 1,
        options,
        followUp: { kind: "enrichment", urls: [job] },
      },
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect(requests).toBe(0);
});
