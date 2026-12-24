import assert from "node:assert/strict";
import test from "node:test";
import { page, job, setup, manualClock } from "./engine-helpers.mjs";

test("ranking handles missing or unknown metadata safely and breaks ties deterministically", async () => {
  const time = manualClock();
  const explicitUnknownRemote = job("a", "unk-remote", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "unknown" },
    publishedAt: null,
  });
  const confirmedRemote = job("a", "conf-remote", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "confirmed" },
    publishedAt: null,
  });
  const engine = setup(
    { a: () => page([explicitUnknownRemote, confirmedRemote]) },
    time,
  );

  // Explicit unknown remoteEligible must NOT receive a remote match score of 1!
  const remotePref = await engine.search(
    {
      query: "Frontend Engineer",
      preferences: { remote: true },
    },
    { providers: ["a"] },
  );
  assert.equal(
    remotePref.opportunities[0].job.sources[0].postingId,
    "conf-remote",
  );
  const unkEntry = remotePref.opportunities.find(
    (o) => o.job.sources[0].postingId === "unk-remote",
  );
  assert.equal(
    unkEntry.contributions.find((c) => c.criterion === "remote").score,
    0,
  );
  // Missing publishedAt gets neutral 0.5 in augment default ranking when preferRecent is unset.
  assert.equal(
    unkEntry.contributions.find((c) => c.criterion === "recency").score,
    0.5,
  );

  // Deterministic tie-breaking: confirmed precedes uncertain, then deterministic identity.
  const tieA = job("a", "tie-a", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "confirmed" },
  });
  const tieB = job("a", "tie-b", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "inferred" },
  });
  const tieC = job("a", "tie-c", {
    title: "Frontend Engineer",
    remoteEligible: true,
    fieldStates: { remoteEligible: "confirmed" },
  });
  const tieEngine = setup({ a: () => page([tieC, tieB, tieA]) }, time);
  const tied = await tieEngine.search(
    {
      query: "Frontend Engineer",
      filters: { remote: true, unknownPolicy: "strict" },
      preferences: { mode: "replace", skills: ["TypeScript"] },
    },
    { providers: ["a"] },
  );
  assert.deepEqual(
    tied.opportunities.map((o) => [o.job.sources[0].postingId, o.matchStatus]),
    [
      ["tie-a", "confirmed"],
      ["tie-c", "confirmed"],
      ["tie-b", "uncertain"],
    ],
  );
});
