import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeError } from "../dist/index.js";
import {
  makeGatewayCaps,
  makeMockExecuteResponse,
  makeGatewayRuntime,
} from "./v053-premerge-hardening-helpers.mjs";

test("P2 repro: exhausted lifecycle deadline under injected clock prevents Core execution", async () => {
  let clockNow = 0;
  let executeCalls = 0;
  const caps = makeGatewayCaps();
  const runtime = makeGatewayRuntime(null, {
    clock: {
      now: () => clockNow,
      monotonic: () => clockNow,
      schedule: () => () => {},
    },
    gatewayDeps: {
      now: () => clockNow,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/v1/capabilities") {
          clockNow += 750;
          return Response.json(caps);
        }
        executeCalls++;
        return makeMockExecuteResponse("req-p2-deadline");
      },
    },
  });

  await assert.rejects(
    () =>
      runtime.search({
        query: "Frontend",
        profile: "quick",
        execution: { deadlineMs: 500 },
      }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );
  assert.equal(executeCalls, 0);
});

test("P2 deadlines: zero remaining, positive remaining (500-300=200), host vs requested deadline, and discovery cancellation", async () => {
  const caps = makeGatewayCaps();
  let clockNow = 1000;
  let execCalls = 0;
  let seenTimeoutMs;

  const makeClockRuntime = (fetchFn) =>
    makeGatewayRuntime(null, {
      clock: {
        now: () => clockNow,
        monotonic: () => clockNow,
        schedule: () => () => {},
      },
      gatewayDeps: { now: () => clockNow, fetch: fetchFn },
    });

  // Exactly 0ms remaining (deadlineAtMs === nowMs) -> REQUEST_TIMEOUT (504), 0 calls
  const zeroRuntime = makeClockRuntime(async () => {
    execCalls++;
    return Response.json(caps);
  });
  await assert.rejects(
    () =>
      zeroRuntime.search(
        { query: "Frontend", profile: "quick" },
        { deadlineAtMs: clockNow },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );
  assert.equal(execCalls, 0);

  // Discovery consumes 300ms of a 500ms requested deadline -> Core receives at most 200ms
  clockNow = 0;
  const remainingRuntime = makeClockRuntime(async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      clockNow += 300;
      return Response.json(caps);
    }
    execCalls++;
    seenTimeoutMs = JSON.parse(String(init?.body))?.input?.timeoutMs;
    return makeMockExecuteResponse("req-rem-200", 200);
  });
  const remRes = await remainingRuntime.search({
    query: "Frontend",
    profile: "quick",
    execution: { deadlineMs: 500 },
  });
  assert.equal(remRes.metadata.status, "complete");
  assert.equal(execCalls, 1);
  assert.ok(seenTimeoutMs !== undefined && seenTimeoutMs <= 200);

  // Requested deadline (400ms) shorter than host deadlineAtMs (+5000ms)
  clockNow = 0;
  const reqShorterRuntime = makeClockRuntime(async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      clockNow += 250;
      return Response.json(caps);
    }
    seenTimeoutMs = JSON.parse(String(init?.body))?.input?.timeoutMs;
    return makeMockExecuteResponse("req-shorter", 150);
  });
  await reqShorterRuntime.search(
    { query: "Frontend", profile: "quick", execution: { deadlineMs: 400 } },
    { deadlineAtMs: 5_000 },
  );
  assert.ok(seenTimeoutMs !== undefined && seenTimeoutMs <= 150);

  // Host deadlineAtMs (+250ms) shorter than requested deadline (5000ms)
  clockNow = 0;
  const hostShorterRuntime = makeClockRuntime(async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      clockNow += 100;
      return Response.json(caps);
    }
    seenTimeoutMs = JSON.parse(String(init?.body))?.input?.timeoutMs;
    return makeMockExecuteResponse("req-host-shorter", 135);
  });
  await hostShorterRuntime.search(
    { query: "Frontend", profile: "quick", execution: { deadlineMs: 5_000 } },
    { deadlineAtMs: 250 },
  );
  assert.ok(seenTimeoutMs !== undefined && seenTimeoutMs <= 135);

  // Deadline exceeded during planning (after discovery returned cleanly, before executeSearchPlan)
  clockNow = 0;
  execCalls = 0;
  const planningTimeoutRuntime = makeClockRuntime(async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      clockNow = 500;
      return Response.json(caps);
    }
    execCalls++;
    return makeMockExecuteResponse("req-plan-to");
  });
  await assert.rejects(
    () =>
      planningTimeoutRuntime.search({
        query: "Frontend",
        profile: "quick",
        execution: { deadlineMs: 500 },
      }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );
  assert.equal(execCalls, 0);

  // Pre-aborted caller signal in validateRequest & listProviders -> REQUEST_CANCELLED (408) with 0 calls
  const preAbort = new AbortController();
  preAbort.abort(new DOMException("Cancelled", "AbortError"));
  let abortCalls = 0;
  const abortRuntime = makeClockRuntime(async () => {
    abortCalls++;
    return Response.json(caps);
  });
  await assert.rejects(
    () =>
      abortRuntime.validateRequest(
        { query: "Frontend", profile: "quick" },
        { signal: preAbort.signal },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_CANCELLED" &&
      err.status === 408,
  );
  await assert.rejects(
    () => abortRuntime.listProviders({}, { signal: preAbort.signal }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_CANCELLED" &&
      err.status === 408,
  );
  assert.equal(abortCalls, 0);

  // Caller cancellation during discovery -> REQUEST_CANCELLED (408), 0 execute calls
  const midAbort = new AbortController();
  let midExecs = 0;
  const midAbortRuntime = makeClockRuntime(async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      midAbort.abort(new DOMException("User aborted", "AbortError"));
      return Response.json(caps);
    }
    midExecs++;
    return makeMockExecuteResponse("req-never");
  });
  await assert.rejects(
    () =>
      midAbortRuntime.search(
        { query: "Frontend", profile: "quick" },
        { signal: midAbort.signal },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_CANCELLED" &&
      err.status === 408,
  );
  assert.equal(midExecs, 0);
});

test("P2 deadlines: expiration during active multi-page execution preserves page 1 as partial deadline result", async () => {
  let clockNow = 0;
  let pages = 0;
  const caps = makeGatewayCaps();
  const runtime = makeGatewayRuntime(null, {
    clock: {
      now: () => clockNow,
      monotonic: () => clockNow,
      schedule: () => () => {},
    },
    gatewayDeps: {
      now: () => clockNow,
      fetch: async () => {
        pages++;
        clockNow = 350;
        return Response.json({
          requestId: "req-page-1",
          provider: "mock",
          operation: "search",
          data: {
            opportunities: [
              {
                title: "Frontend Engineer",
                company: "Acme",
                excerpt: "React role",
                locations: ["Remote"],
                remoteEligible: true,
                employmentTypes: ["full-time"],
                salary: null,
                requiredSkills: ["TypeScript"],
                publishedAt: "2026-12-01T00:00:00.000Z",
                applicationUrl: "https://example.invalid/jobs/p1",
                visaSponsorship: null,
                timezones: null,
                seniority: "senior",
                language: "en",
                sources: [
                  {
                    provider: "mock",
                    postingId: "p1",
                    url: "https://example.invalid/jobs/p1",
                    retrievedAt: "2026-12-10T00:00:00.000Z",
                    evidence: [],
                  },
                ],
              },
            ],
            nextCursor: "page-2",
            errors: [],
            usage: {
              requests: 1,
              retries: 0,
              modelInvocations: 0,
              inputTokens: null,
              outputTokens: null,
              reportedCost: null,
              estimatedCost: null,
            },
          },
          metadata: {
            durationMs: 1,
            upstreamDurationMs: 1,
            timeoutMs: 300,
            quotaUnits: 1,
          },
        });
      },
    },
  });

  const result = await runtime.search(
    {
      query: "Frontend",
      providers: ["mock"],
      execution: { deadlineMs: 300, requestBudget: 3 },
    },
    { gatewayCapabilities: caps },
  );
  assert.equal(pages, 1);
  assert.equal(result.metadata.status, "partial");
  assert.equal(result.metadata.providers[0]?.stopReason, "deadline");
  assert.equal(result.opportunities.length, 1);
});
