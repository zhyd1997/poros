import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { collect, replay } from "../scripts/eval/capture.mjs";
const now = new Date("2026-12-23T12:00:00Z");
test("offline evaluation reproduces the baseline and compares deterministic candidates", () => {
  const base = new URL("../scripts/eval/baseline.json", import.meta.url);
  const run = (...args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL("./search.mjs", base)), "--json", ...args],
        { env: {} },
      ),
    );
  assert.deepEqual(run(), JSON.parse(readFileSync(base)));
  const enhanced = run("--enhanced", "--baseline", fileURLToPath(base));
  assert.deepEqual(
    enhanced,
    run("--enhanced", "--baseline", fileURLToPath(base)),
  );
  assert.ok(enhanced.delta.relevant > 0);
  assert.equal(enhanced.metrics.estimatedUSD, null);
  assert.equal(enhanced.delta.usdPerRelevant, null);
  assert.ok(enhanced.coverageDelta.remoteEligible.inferred > 0);
  assert.equal(enhanced.coverageDelta.remoteEligible.confirmed, 0);
});
test("Snapshot fails closed before dispatch, preserves omissions and replays only sanitized fields", async () => {
  const opts = { snapshot: "2026-10-01", maxUsd: 0.02, type: "lite" };
  let calls = 0;
  const deps = {
    key: "placeholder-key",
    now,
    fetchImpl: async (url, init) => {
      calls++;
      assert.equal(url, "https://api.exa.ai/search");
      assert.deepEqual(JSON.parse(init.body).contents, {
        highlights: true,
        snapshotAsOf: opts.snapshot,
      });
      return Response.json({
        results: [
          {
            title: "Private Frontend Engineer",
            url: "https://company.example/jobs/43?token=secret",
            highlights: ["React person@example.org"],
          },
          {
            title: "Unexpected",
            url: "https://company.example/jobs/12",
            source: "live",
          },
        ],
        statuses: [
          {
            status: "error",
            id: "missing",
            error: { tag: "CONTENT_NOT_CACHED" },
          },
        ],
      });
    },
  };
  for (const invalid of [
    { type: "deep" },
    { snapshot: "2026-02-30" },
    { snapshot: "2030-01-01" },
    { snapshot: "" },
    { livecrawlTimeout: 5 },
    { maxAgeHours: -1 },
    { subpages: 1 },
    { startPublishedDate: "2025-01-01" },
    { maxUsd: 0 },
    { maxRequests: 0 },
  ]) {
    await assert.rejects(collect({ ...opts, ...invalid }, deps));
  }
  assert.equal(calls, 0);
  const data = await collect(opts, deps);
  assert.equal(calls, 1);
  assert.doesNotMatch(
    JSON.stringify(data),
    /private|secret|company|placeholder|person/i,
  );
  const result = await replay(data);
  assert.equal(result.missingCached, 1);
  assert.equal(result.received, 1);
  assert.equal(result.status, "partial");
  assert.equal(result.reference, "2026-10-01T00:00:00Z");
  assert.deepEqual(result, await replay(data));
  assert.equal(
    (
      await collect(opts, {
        ...deps,
        fetchImpl: async () => new Response("", { status: 403 }),
      })
    ).status,
    "failed",
  );
});
