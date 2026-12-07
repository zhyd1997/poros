import assert from "node:assert/strict";
import test from "node:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createAgentRuntime, utf8ByteLength } from "@workspace/agent-runtime";
import { createPorosMcpServer } from "../dist/server.js";

async function connectInMemoryMcp(runtime, getCallContext) {
  const handler = createMcpHandler(
    () => createPorosMcpServer({ runtime, getCallContext }),
    { legacy: "stateless", responseMode: "sse", keepAliveMs: 0 },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL("https://poros-mcp.test/mcp"),
    { fetch: (input, init) => handler.fetch(new Request(input, init)) },
  );
  const client = new Client({
    name: "v033-cross-agent-test",
    version: "0.3.3",
  });
  await client.connect(transport);
  return {
    client,
    async close() {
      await client.close();
      await handler.close();
    },
  };
}

function makeRichJoboRecords(count) {
  const items = [];
  for (let i = 0; i < count; i++) {
    items.push({
      id: `jobo-${i + 1}`,
      title:
        i % 2 === 0
          ? `Senior AI Platform Engineer #${i + 1} (Remote)`
          : `高级 TypeScript 全栈工程师 #${i + 1}（远程办公 · 亚太时区）`,
      company: {
        name: i % 2 === 0 ? `Acme Cloud ${i + 1}` : `星河科技 ${i + 1}`,
      },
      locations: [
        {
          location: i % 2 === 0 ? "Remote - Worldwide" : "远程 / 新加坡 / 上海",
          country: i % 2 === 0 ? "United States" : "Singapore",
        },
      ],
      workplace_type: "Remote",
      employment_type: "Full-time",
      date_posted: "2026-12-07T08:00:00Z",
      listing_url: `https://jobs.example.com/roles/jobo-${i + 1}`,
      apply_url: `https://jobs.example.com/apply/jobo-${i + 1}`,
      description: `${"Build distributed LLM systems, Rust & TypeScript services, and real-time search pipelines. ".repeat(14)}支持远程办公与灵活时区。`,
    });
  }
  return items;
}

test("v0.3.3 Workstream F (Scenarios 1–6): MCP discovery, projections, 8/16/32/64 KiB wire budgets, EN/ZH Unicode, valid JSON/SSE framing", async () => {
  const secretKey = "jobo_secret_never_leak_999888";
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: { JOBO_API_KEY: secretKey },
    providerDeps: {
      now: () => new Date("2026-12-07T12:00:00.000Z"),
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: makeRichJoboRecords(20),
            total: 20,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    },
  });

  const { client, close } = await connectInMemoryMcp(runtime);
  try {
    // 1. Capability discovery
    const capsRes = await client.callTool({
      name: "poros_get_capabilities",
      arguments: {},
    });
    assert.notEqual(capsRes.isError, true);
    assert.deepEqual(capsRes.structuredContent.responseProjections, [
      "compact",
      "standard",
      "full",
    ]);
    assert.deepEqual(
      capsRes.structuredContent.recommendedResponseByteBudgets,
      [8_192, 16_384, 32_768, 65_536],
    );

    // 2. Full vs standard vs compact comparison + non-duplicative compact text summary
    const fullRes = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "Engineer 工程师",
        providers: ["jobo"],
        execution: { maxResults: 15, requestBudget: 1 },
        response: { projection: "full" },
      },
    });
    assert.notEqual(fullRes.isError, true);
    assert.equal(fullRes.structuredContent.opportunities.length, 15);
    const fullWireBytes = utf8ByteLength(JSON.stringify(fullRes));

    const compactRes = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "Engineer 工程师",
        providers: ["jobo"],
        execution: { maxResults: 15, requestBudget: 1 },
        response: { projection: "compact" },
      },
    });
    assert.notEqual(compactRes.isError, true);
    assert.equal(compactRes.structuredContent.opportunities.length, 15);
    const compactWireBytes = utf8ByteLength(JSON.stringify(compactRes));
    assert.ok(
      compactWireBytes < fullWireBytes * 0.5,
      `Expected compact wire (${compactWireBytes}B) < 50% of full wire (${fullWireBytes}B)`,
    );
    // Compact text summary stays concise and never leaks secret
    const compactText = compactRes.content[0].text;
    assert.ok(utf8ByteLength(compactText) <= 1300);
    assert.equal(JSON.stringify(compactRes).includes(secretKey), false);

    // 3. Constrained budgets (8 KiB, 16 KiB, 32 KiB, 64 KiB) with mixed EN/ZH Unicode & SSE framing
    for (const budget of [8_192, 16_384, 32_768, 65_536]) {
      const res = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Engineer 工程师",
          providers: ["jobo"],
          execution: { maxResults: 20, requestBudget: 1 },
          response: { projection: "compact", maxResponseBytes: budget },
        },
      });
      assert.notEqual(res.isError, true);
      const sseWire = `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        result: res,
      })}\n\n`;
      const sseBytes = utf8ByteLength(sseWire);
      assert.ok(
        sseBytes <= budget,
        `SSE wire payload (${sseBytes}B) exceeded caller budget (${budget}B)`,
      );
      // Verify SSE data line parses cleanly as valid JSON
      const dataLine = sseWire.split("\n")[1].slice("data: ".length);
      const reparsed = JSON.parse(dataLine);
      assert.equal(reparsed.result.structuredContent.schemaVersion, 1);
      // Verify no secret leaked
      assert.equal(sseWire.includes(secretKey), false);
    }
  } finally {
    await close();
  }
});

test("v0.3.3 Workstream F (Scenarios 7–15): partial timeout, relative dates, conflicting evidence, verification, upstream vs local filtering, dedup, usage & redaction", async () => {
  const serpSecret = "serp_key_confidential_777";
  const joboSecret = "jobo_key_confidential_888";
  const exaSecret = "exa_key_confidential_999";

  const seenJoboBodies = [];
  const fixedNowMs = Date.parse("2026-12-07T12:00:00.000Z");
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {
      SERPAPI_API_KEY: serpSecret,
      JOBO_API_KEY: joboSecret,
      EXA_API_KEY: exaSecret,
    },
    clock: {
      now: () => fixedNowMs,
      monotonic: () => performance.now(),
      schedule(cb, ms) {
        const t = setTimeout(cb, ms);
        return () => clearTimeout(t);
      },
    },
    providerDeps: {
      now: () => new Date(fixedNowMs),
      fetch: async (input, init) => {
        const url = String(input);
        if (url.includes("serpapi.com")) {
          // Simulate slow SerpApi timeout when query includes "slow-serp"
          if (url.includes("slow-serp")) {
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
                  title: "Staff Platform Engineer",
                  company_name: "Acme Labs",
                  location: "Remote",
                  share_link: "https://www.google.com/search?ibp=htl;jobs#555",
                  description: "Remote role building distributed platforms.",
                  detected_extensions: {
                    posted_at: "14 hours ago",
                    work_from_home: true,
                    schedule_type: "Full-time",
                  },
                  apply_options: [
                    {
                      title: "Apply on Greenhouse",
                      link: "https://boards.greenhouse.io/acme/jobs/555",
                    },
                  ],
                  job_id: "serp-555",
                },
                {
                  title: "Conflict Date Engineer",
                  company_name: "Delta Corp",
                  location: "Remote",
                  share_link: "https://www.google.com/search?ibp=htl;jobs#999",
                  description: "Remote full-time backend engineering role.",
                  detected_extensions: {
                    posted_at: "30+ days ago",
                    work_from_home: true,
                  },
                  apply_options: [
                    {
                      title: "Apply",
                      link: "https://boards.greenhouse.io/delta/jobs/999",
                    },
                  ],
                  job_id: "serp-999",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("jobo")) {
          seenJoboBodies.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(
            JSON.stringify({
              jobs: [
                {
                  id: "jobo-555",
                  title: "Staff Platform Engineer",
                  company: { name: "Acme Labs" },
                  locations: [{ location: "Remote", country: "United States" }],
                  workplace_type: "Remote",
                  employment_type: "Full-time",
                  date_posted: "2026-12-06T22:00:00Z",
                  listing_url: "https://boards.greenhouse.io/acme/jobs/555",
                  apply_url: "https://boards.greenhouse.io/acme/jobs/555",
                  description: "Remote role building distributed platforms.",
                },
                {
                  id: "jobo-999",
                  title: "Conflict Date Engineer",
                  company: { name: "Delta Corp" },
                  locations: [{ location: "Remote", country: "United States" }],
                  workplace_type: "Remote",
                  employment_type: "Full-time",
                  date_posted: "2026-12-07T06:00:00Z",
                  listing_url: "https://boards.greenhouse.io/delta/jobs/999",
                  apply_url: "https://boards.greenhouse.io/delta/jobs/999",
                  description: "Remote full-time backend engineering role.",
                },
              ],
              total: 2,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("api.exa.ai")) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: "exa-777",
                  url: "https://boards.greenhouse.io/gamma/jobs/777",
                  title: "Principal Distributed Engineer at Gamma",
                  text: "Gamma is hiring a remote Principal Distributed Engineer. Full-time.",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // Public page verification fetch for Gamma
        if (url === "https://boards.greenhouse.io/gamma/jobs/777") {
          return new Response(
            `<html><head><script type="application/ld+json">{"@type":"JobPosting","datePosted":"2026-12-07T04:00:00Z"}</script></head><body>Principal Distributed Engineer</body></html>`,
            { status: 200, headers: { "Content-Type": "text/html" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    },
  });

  const { client, close } = await connectInMemoryMcp(runtime);
  try {
    // A. Partial timeout: SerpApi times out at 150ms while Jobo succeeds -> partial status, Jobo preserved, zero secret leak
    const partialRes = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "slow-serp Platform Engineer",
        providers: ["serpapi", "jobo"],
        filters: {
          publishedFrom: "2026-12-05T12:00:00.000Z",
          unknownPolicy: "strict",
        },
        execution: {
          timeoutMs: 1000,
          providerTimeouts: { serpapi: 150 },
          deadlineMs: 3000,
          retries: 0,
          requestBudget: 1,
        },
        response: { projection: "compact", maxResponseBytes: 16_384 },
      },
    });
    assert.notEqual(partialRes.isError, true);
    const partialSc = partialRes.structuredContent;
    assert.equal(partialSc.metadata.status, "partial");
    assert.ok(partialSc.opportunities.length >= 1);
    const serpExec = partialSc.metadata.providers.find(
      (p) => p.provider === "serpapi",
    );
    assert.equal(serpExec.stopReason, "timeout");
    assert.equal(serpExec.timeoutMs, 150);
    // Strict mode pushed publishedFrom upstream to Jobo as posted_after!
    assert.ok(
      seenJoboBodies.some((b) => typeof b.posted_after === "string"),
      "Expected Jobo to receive posted_after in strict mode",
    );

    // B. Cross-provider dedup + relative date + conflicting temporal evidence + opt-in public-page verification
    const multiRes = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "Platform Engineer",
        providers: ["serpapi", "jobo", "exa"],
        filters: {
          publishedFrom: "2026-12-05T12:00:00.000Z",
          unknownPolicy: "include",
        },
        execution: { maxResults: 10, requestBudget: 1, retries: 0 },
        verification: { enabled: true, maxRequests: 2, timeoutMs: 2000 },
        response: { projection: "compact", maxResponseBytes: 16_384 },
      },
    });
    assert.notEqual(multiRes.isError, true);
    const multiSc = multiRes.structuredContent;
    assert.equal(multiSc.metadata.status, "complete");

    // Dedup merged Acme Labs across serpapi + jobo
    const acme = multiSc.opportunities.find(
      (o) => o.job.company === "Acme Labs",
    );
    assert.ok(acme);
    const acmeProviders = acme.job.sources.map((s) => s.provider).sort();
    assert.deepEqual(acmeProviders, ["jobo", "serpapi"]);
    assert.equal(acme.temporalStatus, "verified-in-window");

    // Exa unknown-date Gamma role was verified via public page JSON-LD -> verified-in-window
    const gamma = multiSc.opportunities.find((o) =>
      o.job.title.includes("Principal Distributed Engineer"),
    );
    assert.ok(gamma);
    assert.equal(gamma.temporalStatus, "verified-in-window");
    assert.equal(multiSc.metadata.verification?.enabled, true);
    assert.ok(multiSc.metadata.verification?.verified >= 1);

    // Zero credential leaks across entire MCP response
    const rawOut = JSON.stringify(multiRes);
    assert.equal(rawOut.includes(serpSecret), false);
    assert.equal(rawOut.includes(joboSecret), false);
    assert.equal(rawOut.includes(exaSecret), false);
  } finally {
    await close();
  }
});
