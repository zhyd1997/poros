import assert from "node:assert/strict";
import test from "node:test";
import { deduplicateJobs } from "@workspace/core";
import { computeOpportunityId, projectSearchResult } from "../dist/index.js";
import { makeFullJob, makeResult } from "./branch-coverage-helpers.mjs";

function job(provider = "ats", postingId = "001", id = "R123") {
  const url = "https://acme.test/jobs/42";
  return makeFullJob({
    applicationUrl: url,
    sources: [
      {
        provider,
        postingId,
        ...(id ? { employerRequisitionId: id } : {}),
        url: "https://" + provider + ".test/jobs/" + postingId,
        evidence: [],
        retrievedAt: "2026-12-01T00:00:00Z",
      },
    ],
    fieldStates: undefined,
    publishedWindow: undefined,
    geoEligibility: undefined,
  });
}

test("scoped requisitions survive new providers, employer suffixes, tracking and new URLs", () => {
  const a = job();
  const b = {
    ...job("feed", "002", " ｒ１２３ "),
    company: "Acme Ltd.",
    applicationUrl: "https://feed.test/jobs/123?trk=1",
  };
  const [merged] = deduplicateJobs([a, b]);
  assert.equal(merged.sources.length, 2);
  const id = computeOpportunityId(a);
  for (const record of [
    b,
    merged,
    { ...merged, sources: merged.sources.toReversed() },
  ]) {
    assert.equal(computeOpportunityId(record), id);
  }
  assert.notEqual(computeOpportunityId(job("feed", "002", "R124")), id);
  assert.notEqual(computeOpportunityId({ ...a, company: "Other" }), id);
  assert.notEqual(
    computeOpportunityId({ ...a, fieldStates: { company: "inferred" } }),
    id,
  );
});

test("disputed requisitions and shared URLs cannot hide conflicting provider postings", () => {
  for (const req of ["R123", null]) {
    const jobs = [job("ats", "001", req), job("ats", "002", req)];
    const forward = deduplicateJobs(jobs);
    const reverse = deduplicateJobs(jobs.toReversed());
    assert.equal(forward.length, 2);
    assert.equal(new Set(forward.map(computeOpportunityId)).size, 2);
    assert.deepEqual(
      forward.map(computeOpportunityId),
      reverse.map(computeOpportunityId).reverse(),
    );
  }
});

test("all projections honor an existing explicit ID", () => {
  const result = makeResult({ id: "opp_0123456789abcdef" });
  for (const projection of ["compact", "standard", "full"]) {
    assert.equal(
      projectSearchResult(result, projection).opportunities[0].job.id,
      "opp_0123456789abcdef",
    );
  }
});

test("undisputed legacy URL IDs remain stable independent of tracking and source order", () => {
  const legacy = makeFullJob({ applicationUrl: "https://acme.test/jobs/42" });
  assert.equal(computeOpportunityId(legacy), "opp_8687c34cbdcd154a");
  assert.equal(
    computeOpportunityId({
      ...legacy,
      applicationUrl: "https://acme.test/jobs/42/?gclid=x&trk=foo#fragment",
    }),
    computeOpportunityId(legacy),
  );
  legacy.applicationUrl = null;
  assert.equal(
    computeOpportunityId(legacy),
    computeOpportunityId({ ...legacy, sources: legacy.sources.toReversed() }),
  );
  assert.equal(computeOpportunityId(makeFullJob()), "opp_372e8b6a2cb7118e");
});

test("repeated generic application links do not collapse different postings", () => {
  const records = ["001", "002"].map((id) => ({
    ...job("ats", id, null),
    applicationUrl: "https://acme.test/careers",
  }));
  const retained = deduplicateJobs(records);
  assert.equal(new Set(retained.map(computeOpportunityId)).size, 2);
});

test("a unique supplied ID survives reconciliation regardless of which provider supplies it", () => {
  const a = job();
  const b = { ...job("feed", "2"), id: "opp_0011223344556677" };
  for (const records of [
    [a, b],
    [b, a],
  ]) {
    const [merged] = deduplicateJobs(records);
    assert.equal(computeOpportunityId(merged), b.id);
  }
});

const landing = "https://acme.example/careers";
function feedJob(title, number, genericSource) {
  const record = job("feed", null, null);
  const url = "https://acme.example/jobs/" + number;
  record.title = title;
  record.applicationUrl = genericSource ? url : landing;
  record.sources[0].url = genericSource ? landing : url;
  return record;
}

for (const genericSource of [true, false]) {
  test(
    "null posting IDs retain independent IDs with a generic " +
      (genericSource ? "source" : "application") +
      " URL",
    () => {
      const rows = [
        feedJob("Frontend Engineer", 101, genericSource),
        feedJob("Backend Engineer", 103, genericSource),
      ];
      const expected = rows.map(computeOpportunityId);
      assert.equal(new Set(expected).size, 2);
      const extra = feedJob("Data Engineer", 204, genericSource);
      for (const input of [
        rows,
        rows.toReversed(),
        [extra, ...rows],
        ...rows.map((r) => [r]),
      ]) {
        const results = deduplicateJobs(input);
        assert.equal(results.length, input.length);
        for (const result of results) {
          const original = input.find((r) => r.title === result.title);
          assert.equal(
            computeOpportunityId(result),
            computeOpportunityId(original),
          );
        }
      }
    },
  );
}

test("a contested posting URL cannot hide distinct posting links or provider IDs", () => {
  for (const sharedSource of [false, true]) {
    const rows = [101, 103].map((id) => {
      const record = feedJob("Engineer " + id, id, sharedSource);
      if (sharedSource) record.sources[0].url = "https://acme.example/jobs/999";
      else record.applicationUrl = "https://acme.example/jobs/999";
      return record;
    });
    const results = deduplicateJobs(rows);
    const ids = results.map(computeOpportunityId);
    assert.equal(new Set(ids).size, 2);
    assert.deepEqual(
      ids,
      rows.map((r) =>
        computeOpportunityId({
          ...r,
          applicationUrl: sharedSource ? r.applicationUrl : r.sources[0].url,
        }),
      ),
    );
    for (const record of results) {
      const sources = [...record.sources, job("another", "9", null).sources[0]];
      assert.equal(
        computeOpportunityId({ ...record, sources }),
        computeOpportunityId({ ...record, sources: sources.toReversed() }),
      );
    }
  }
  const onlyGeneric = ["1", "2"].map((id) => {
    const record = job("feed", id, null);
    record.applicationUrl = record.sources[0].url = landing;
    return record;
  });
  assert.equal(
    new Set(deduplicateJobs(onlyGeneric).map(computeOpportunityId)).size,
    2,
  );
});

test("reused unrecognized legacy permalinks cannot hide different provider postings", () => {
  const records = ["1", "2"].map((id) => {
    const row = job("feed", id, null);
    row.applicationUrl = "https://acme.example/role/shared?trk=" + id;
    row.sources[0].url = landing;
    return row;
  });
  const retained = deduplicateJobs(records);
  assert.equal(new Set(retained.map(computeOpportunityId)).size, 2);
  assert.deepEqual(
    deduplicateJobs(JSON.parse(JSON.stringify(retained))),
    retained,
  );
});

test("disputed requisitions still distinguish specific applications when local IDs are absent", () => {
  const records = ["Frontend", "Backend"].map((title, i) => {
    const row = feedJob(title + " Engineer", 101 + i, true);
    row.sources[0].employerRequisitionId = "R123";
    return row;
  });
  assert.equal(
    new Set(deduplicateJobs(records).map(computeOpportunityId)).size,
    2,
  );
});

test("posting hashes are invariant across bounded combinations of providers, tracking aliases and unrelated jobs", () => {
  const expected = computeOpportunityId(feedJob("Engineer", 101, true));
  for (const genericSource of [true, false]) {
    for (const provider of ["feed", "other"]) {
      for (const postingId of [null, "A"]) {
        for (const suffix of ["", "/?trk=social", "?utm_source=board#here"]) {
          const row = feedJob("Engineer", 101, genericSource);
          const [source] = row.sources;
          source.provider = provider;
          source.postingId = postingId;
          source.url += suffix;
          row.applicationUrl += suffix;
          const extra = feedJob("Engineer", 103, !genericSource);
          const peer = feedJob("Engineer", 101, !genericSource);
          peer.sources[0].provider = "mirror";
          for (const input of [
            [row],
            [extra, row],
            [row, peer, extra],
            [extra, peer, row],
          ]) {
            const result = deduplicateJobs(input);
            assert.equal(result.length, input.includes(extra) ? 2 : 1);
            const match = result.find((j) =>
              [j.applicationUrl, ...j.sources.map((s) => s.url)].some((url) =>
                url.includes("/jobs/101"),
              ),
            );
            assert.equal(match.sources.length, input.includes(peer) ? 2 : 1);
            assert.equal(computeOpportunityId(match), expected);
          }
        }
      }
    }
  }
});
