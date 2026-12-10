import assert from "node:assert/strict";
import test from "node:test";
import {
  createPublicPagePublicationVerifier,
  extractPublicationMetadataFromHtml,
  isSafePublicVerificationUrl,
} from "../dist/index.js";

test("v0.3.4 SSRF hardening rejects additional dangerous URL shapes", () => {
  const blocked = [
    "ftp://jobs.example.com/1",
    "file:///etc/passwd",
    "https://0x7f000001/job",
    "https://0177.0.0.1/job",
    "https://[::ffff:127.0.0.1]/job",
    "https://[fc00::1]/job",
    "https://[fe80::1]/job",
    "https://metadata/computeMetadata/v1/",
    "https://instance-data/latest/meta-data/",
    "https://evil.nip.io/job",
    "https://app.sslip.io/job",
    "https://x.xip.io/job",
    "https://jobs.example.com.internal/job",
    "https://jobs.example.com.lan/job",
    "https://user@jobs.example.com/job",
  ];
  for (const raw of blocked) {
    assert.equal(
      isSafePublicVerificationUrl(raw),
      null,
      `Expected ${raw} to be blocked`,
    );
  }

  assert.ok(
    isSafePublicVerificationUrl("https://jobs.lever.co/acme/abcd-1234-efgh"),
  );
});

test("v0.3.4 listing availability never infers closed/expired from timeout or rate-limit responses", async () => {
  const ref = "2026-12-07T12:00:00.000Z";
  const dummyJob = {
    title: "Backend Engineer",
    language: "en",
    company: "Acme",
    excerpt: null,
    locations: null,
    remoteEligible: null,
    geoRestrictions: null,
    employmentTypes: null,
    salary: null,
    requiredSkills: null,
    publishedAt: null,
    updatedAt: null,
    applicationUrl: "https://boards.greenhouse.io/acme/jobs/42",
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: null,
    sources: [
      {
        provider: "greenhouse",
        url: "https://boards.greenhouse.io/acme/jobs/42",
        retrievedAt: ref,
        evidence: [],
      },
    ],
  };

  const verifier = createPublicPagePublicationVerifier({
    fetch: async (input) => {
      const url = String(input);
      if (url.includes("/timeout")) {
        const err = new Error("aborted");
        err.name = "TimeoutError";
        throw err;
      }
      if (url.includes("/429")) {
        return new Response("Too Many Requests", { status: 429 });
      }
      if (url.includes("/503")) {
        return new Response("Unavailable", { status: 503 });
      }
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    },
  });

  for (const suffix of ["/timeout", "/429", "/503"]) {
    const url = `https://boards.greenhouse.io/acme/jobs${suffix}`;
    const controller = new AbortController();
    if (suffix === "/timeout") {
      controller.abort();
    }
    const result = await verifier.verify({
      job: {
        ...dummyJob,
        applicationUrl: url,
        sources: [{ ...dummyJob.sources[0], url }],
      },
      url,
      referenceTime: ref,
      signal: controller.signal,
      timeoutMs: 50,
    });
    assert.notEqual(result.listingAvailability, "closed");
    assert.notEqual(result.listingAvailability, "expired");
    assert.notEqual(result.listingAvailability, "removed");
    assert.equal(result.listingAvailability, "unknown");
  }
});

test("v0.3.4 conflicting availability evidence surfaces removed and expired conservatively", () => {
  const ref = "2026-12-07T12:00:00.000Z";
  const expired = extractPublicationMetadataFromHtml(
    `<html><head><script type="application/ld+json">
      {"@type":"JobPosting","datePosted":"2026-11-01","validThrough":"2026-11-30T00:00:00Z"}
    </script></head><body><p>This job is no longer accepting applications.</p></body></html>`,
    "text/html",
    ref,
  );
  assert.ok(
    expired.listingAvailability === "expired" ||
      expired.listingAvailability === "closed",
  );

  const removed = extractPublicationMetadataFromHtml(
    `<html><body><p>This job posting has been removed.</p></body></html>`,
    "text/html",
    ref,
  );
  assert.equal(removed.listingAvailability, "removed");
});
