import assert from "node:assert/strict";
import test from "node:test";
import { deduplicateJobs, jobOpportunitySchema } from "@workspace/core";
import { makeReqJob, REF_MS } from "./requisition-deduplication-helpers.mjs";

const landing = "https://acme.example/careers";
const posting = (id) => "https://acme.example/jobs/" + id;
const dedup = (jobs) => deduplicateJobs(jobs, REF_MS);
const roundTrip = (jobs) =>
  JSON.parse(JSON.stringify(jobs)).map((job) =>
    jobOpportunitySchema.parse(job),
  );

function record(provider, postingId, url, applicationUrl) {
  return makeReqJob({
    provider,
    postingId,
    url,
    applicationUrl,
    company: "Acme",
    evidence: [{ field: "original", excerpt: postingId }],
  });
}

function check(jobs, expected) {
  const output = dedup(jobs);
  const membership = output
    .map((job) => job.sources.map((s) => s.evidence[0].excerpt).sort())
    .sort();
  assert.deepEqual(membership, expected);
  const links = (rows) =>
    rows
      .flatMap((j) => j.sources.map((s) => [s.evidence[0].excerpt, s.url]))
      .sort();
  assert.deepEqual(links(output), links(jobs));
  assert.deepEqual(dedup(roundTrip(output)), output);
  return output;
}

for (const genericSource of [false, true]) {
  test(
    "independent provider batches preserve a shared posting " +
      (genericSource ? "application" : "source") +
      " URL",
    () => {
      const make = (provider, id, path) =>
        record(
          provider,
          id,
          genericSource ? landing : posting(path),
          genericSource ? posting(path) : landing,
        );
      const a = [make("jobo", "101", 101), make("jobo", "103", 103)];
      const b = [
        make("jobpostings", "202", 101),
        make("jobpostings", "204", 204),
      ];
      const expected = [["101", "202"], ["103"], ["204"]];
      for (const batches of [
        [a, b],
        [b.toReversed(), a.toReversed()],
      ]) {
        check(batches.flat(), expected);
        check(
          batches.flatMap((batch) => roundTrip(dedup(batch))),
          expected,
        );
      }
    },
  );
}

test("a disputed canonical link leaves the other keys of a merged summary usable", () => {
  const batch = (provider, id, alternate, disputed) => {
    const first = record(
      provider,
      id,
      posting(101) + "?trk=" + id,
      posting(disputed),
    );
    const repeat = record(provider, id, posting(alternate), posting(disputed));
    repeat.sources[0].evidence[0].excerpt += "b";
    const conflict = record(
      provider,
      id + "x",
      posting(id + "x"),
      posting(disputed),
    );
    const result = check(
      [first, repeat, conflict],
      [[id, id + "b"], [id + "x"]],
    );
    return roundTrip(result);
  };
  const left = batch("jobo", "101", 301, 999);
  const right = batch("jobpostings", "202", 302, 888);
  for (const summaries of [
    [...left, ...right],
    [...right, ...left],
  ]) {
    check(summaries, [["101", "101b", "202", "202b"], ["101x"], ["202x"]]);
  }
  // A second shared key remains independent even if both summaries disputed the same link.
  const [other] = batch("jobpostings", "202", 302, 999);
  check([left[0], other], [["101", "101b", "202", "202b"]]);
});

test("a historical URL conflict survives losing a title, a tracking alias and a fresh bridge", () => {
  const a = record("feed", "1", posting(1), posting(9));
  const b = record("feed", "1", posting(2), posting(9));
  b.title = "Different role";
  b.sources[0].evidence[0].excerpt = "2";
  const c = record("other", "3", posting(3), posting(9) + "?trk=alias");
  const previous = roundTrip(check([a, b, c], [["1", "2"], ["3"]]));
  const bridge = record("fresh", "4", posting(4), posting(9));
  check([...previous, bridge], [["1", "2"], ["3"], ["4"]]);
  const legacy = previous.map(({ applicationUrlDisputed: _flag, ...job }) => ({
    ...job,
    disputedIdentities: ["url"],
  }));
  check(roundTrip(legacy), [["1", "2"], ["3"]]);
});

test("a disputed provider posting cannot invalidate a separate shared provider posting", () => {
  const batch = (provider, id) => {
    const first = record(provider, id, posting(id), null);
    const shared = record("shared", "5", posting(id), null);
    shared.sources[0].evidence[0].excerpt = id + "b";
    const conflict = record(provider, id, posting(id + "x"), null);
    conflict.company = "Other";
    conflict.sources[0].evidence[0].excerpt = id + "x";
    return roundTrip(
      check([first, shared, conflict], [[id, id + "b"], [id + "x"]]),
    );
  };
  check(
    [...batch("first", "1"), ...batch("second", "2")],
    [["1", "1b", "2", "2b"], ["1x"], ["2x"]],
  );
});

test("a provider merge retains an undisputed application link for the next batch", () => {
  const first = record("feed", "1", landing, posting(101));
  const alternate = record("feed", "1", landing, posting(202));
  alternate.sources[0].evidence[0].excerpt = "2";
  const conflict = record("feed", "3", landing, posting(101));
  const peer = record("mirror", "4", landing, posting(202) + "?ref=mirror");
  const expected = [["1", "2", "4"], ["3"]];
  const batch = [first, alternate, conflict];
  check([...batch, peer], expected);
  const previous = check(batch, [["1", "2"], ["3"]]);
  assert.equal(previous[0].applicationUrl, alternate.applicationUrl);
  check([...roundTrip(previous), peer], expected);
});
