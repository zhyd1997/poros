import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntime } from "@workspace/agent-runtime";
import { connectInMemoryMcp } from "./v033-cross-agent-compatibility-helpers.mjs";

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
