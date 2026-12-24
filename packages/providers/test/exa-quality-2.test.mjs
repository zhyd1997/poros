import assert from "node:assert/strict";
import test from "node:test";
import {
  title,
  url,
  enrichment,
  success,
  run,
} from "./exa-quality-helpers.mjs";

test("a missing application link can be inferred while availability stays evidence only", async () => {
  const source = "https://example.com/team/announcements/123";
  const rows = [
    {
      url: source,
      title,
      text: "We are hiring a Frontend Engineer. Apply now.",
    },
  ];
  for (const applicationUrl of [
    url,
    "https://example.com/apply",
    "https://example.com/apply?token=secret",
    "https://external.example/apply",
    "https://localhost/apply",
  ]) {
    const result = await run({
      rows,
      options: { scopes: ["web"], enrichment },
      contents: () =>
        success(source, {
          listingAvailability: "closed",
          applicationUrl,
          publishedAt: "2099-01-01",
        }),
    });
    const job = result.opportunities[0].job;
    assert.equal(job.listingAvailability, undefined);
    assert.equal(job.fieldStates.listingAvailability, undefined);
    assert.ok(
      job.sources[0].evidence.some(
        (e) => e.field === "listingAvailability" && e.status === "inferred",
      ),
    );
    assert.equal(job.publishedAt, null);
    if (
      applicationUrl === url ||
      applicationUrl === "https://example.com/apply"
    ) {
      assert.equal(job.applicationUrl, applicationUrl);
      assert.equal(job.fieldStates.applicationUrl, "inferred");
    } else assert.equal(job.applicationUrl, null);
  }
});
