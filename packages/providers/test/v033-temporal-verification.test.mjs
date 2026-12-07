import assert from "node:assert/strict";
import test from "node:test";
import {
  createFirecrawlProvider,
  createPublicPagePublicationVerifier,
  environmentCredentialResolver,
  extractPublicationMetadataFromHtml,
  extractVisiblePublicationSignal,
  isSafePublicVerificationUrl,
} from "../dist/index.js";

test("v0.3.3 Workstream C.4: conservative visible publication extraction ignores modified/retrieved dates", () => {
  const postedDate = extractVisiblePublicationSignal(
    "Senior Backend Engineer\nPosted on 2026-12-06\nUpdated on 2026-12-07",
  );
  assert.equal(postedDate?.kind, "date-only");
  assert.equal(postedDate?.dateOnly, "2026-12-06");

  const chinesePosted = extractVisiblePublicationSignal(
    "前端工程师\n发布时间：2026-12-05\n最后更新：2026-12-07",
  );
  assert.equal(chinesePosted?.kind, "date-only");
  assert.equal(chinesePosted?.dateOnly, "2026-12-05");

  const relativePosted = extractVisiblePublicationSignal(
    "Staff AI Engineer — Posted 14 hours ago in San Francisco",
  );
  assert.equal(relativePosted?.kind, "relative");
  assert.equal(relativePosted?.phrase, "14 hours ago");

  // Must NOT extract updated/modified/retrieved dates without explicit publication label
  const updatedOnly = extractVisiblePublicationSignal(
    "Senior Engineer\nLast updated: 2026-12-07\nRetrieved at: 2026-12-07\nCopyright 2026",
  );
  assert.equal(updatedOnly, null);
});

test("v0.3.3 Workstream C.2: Firecrawl keeps metadata.publishedTime in evidence without substituting for publishedAt", async () => {
  const adapter = createFirecrawlProvider(
    {},
    {
      resolveCredential: environmentCredentialResolver({
        FIRECRAWL_API_KEY: "fc-placeholder-key",
      }),
      now: () => new Date("2026-12-07T12:00:00.000Z"),
      fetch: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              web: [
                {
                  url: "https://boards.greenhouse.io/acme/jobs/12345",
                  title: "Staff Rust Engineer at Acme",
                  description:
                    "Acme is hiring a full-time remote Staff Rust Engineer to build distributed systems. Apply now.",
                  metadata: {
                    publishedTime: "2026-12-06T10:00:00.000Z",
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    },
  );

  const page = await adapter.searchPage(
    { text: "Rust Engineer", filters: {} },
    { cursor: null, limit: 5, signal: new AbortController().signal },
  );
  assert.equal(page.opportunities.length, 1);
  assert.equal(page.opportunities[0]?.publishedAt, null);
  const ev = page.opportunities[0]?.sources[0]?.evidence.find(
    (e) => e.field === "page_published_time",
  );
  assert.ok(ev);
  assert.equal(ev.status, "unknown");
});

test("v0.3.3 Workstream C.5 & C.6: SSRF-hardened URL validation, precedence extraction, and listing availability", async () => {
  // Unsafe URLs must be rejected
  const blockedUrls = [
    "http://jobs.example.com/1",
    "https://user:pass@jobs.example.com/1",
    "https://jobs.example.com:8443/1",
    "https://localhost/job",
    "https://127.0.0.1/job",
    "https://10.0.0.1/job",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/job",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://internal.local/job",
    "https://2130706433/job",
  ];
  for (const raw of blockedUrls) {
    assert.equal(
      isSafePublicVerificationUrl(raw),
      null,
      `Expected ${raw} to be blocked`,
    );
  }
  assert.ok(
    isSafePublicVerificationUrl("https://boards.greenhouse.io/acme/jobs/123"),
  );

  // Precedence: JSON-LD JobPosting.datePosted + validThrough
  const ref = "2026-12-07T12:00:00.000Z";
  const jsonLdHtml = `<!doctype html><html><head>
    <script type="application/ld+json">
      {"@context":"https://schema.org","@type":"JobPosting","title":"ML Engineer","datePosted":"2026-12-06T09:30:00Z","validThrough":"2026-12-31T23:59:59Z"}
    </script></head><body><p>Updated on 2026-12-07</p></body></html>`;
  const extractedJsonLd = extractPublicationMetadataFromHtml(
    jsonLdHtml,
    "text/html",
    ref,
  );
  assert.equal(extractedJsonLd.status, "verified");
  assert.equal(extractedJsonLd.sourcePrecedence, "json-ld");
  assert.equal(
    Date.parse(extractedJsonLd.publishedAt),
    Date.parse("2026-12-06T09:30:00.000Z"),
  );
  assert.equal(extractedJsonLd.publishedState, "confirmed");
  // HTTP 200 without closed/expired cues must stay "unknown" (never assume "open" just from 200)
  assert.equal(extractedJsonLd.listingAvailability, "unknown");

  // Past validThrough -> expired
  const expiredHtml = `<html><head><script type="application/ld+json">
    {"@type":"JobPosting","datePosted":"2026-11-01","validThrough":"2026-11-30T00:00:00Z"}
  </script></head><body>Apply now</body></html>`;
  const extractedExpired = extractPublicationMetadataFromHtml(
    expiredHtml,
    "text/html",
    ref,
  );
  assert.equal(extractedExpired.listingAvailability, "expired");

  // Explicit closed notice -> closed
  const closedHtml = `<html><body><h1>Backend Engineer</h1><p>This job is no longer accepting applications.</p></body></html>`;
  assert.equal(
    extractPublicationMetadataFromHtml(closedHtml, "text/html", ref)
      .listingAvailability,
    "closed",
  );

  // ATS JSON payload: first_published wins over updated_at
  const atsJson = JSON.stringify({
    title: "Staff Engineer",
    first_published: "2026-12-05T14:00:00Z",
    updated_at: "2026-12-07T10:00:00Z",
  });
  const extractedAts = extractPublicationMetadataFromHtml(
    atsJson,
    "application/json",
    ref,
  );
  assert.equal(extractedAts.sourcePrecedence, "ats-metadata");
  assert.equal(
    Date.parse(extractedAts.publishedAt),
    Date.parse("2026-12-05T14:00:00.000Z"),
  );

  // Verifier blocks unsafe redirect to metadata IP & maps 404 to removed
  let fetchCalls = 0;
  const verifier = createPublicPagePublicationVerifier({
    fetch: async (input) => {
      fetchCalls++;
      const url = String(input);
      if (url.includes("/redirect-ssrf")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      if (url.includes("/removed")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.includes("/pdf")) {
        return new Response("%PDF-1.7", {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      return new Response(jsonLdHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  const dummyJob = {
    title: "ML Engineer",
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
    applicationUrl: "https://jobs.example.com/ok",
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: null,
    sources: [
      {
        provider: "exa",
        url: "https://jobs.example.com/ok",
        postingId: null,
        retrievedAt: ref,
        evidence: [],
      },
    ],
  };

  // Unsafe URL -> 0 fetches
  const ssrfDirect = await verifier.verify({
    url: "https://127.0.0.1/internal",
    job: dummyJob,
    referenceTime: ref,
    timeoutMs: 2000,
    signal: new AbortController().signal,
  });
  assert.equal(ssrfDirect.status, "failed");
  assert.equal(ssrfDirect.requests, 0);
  assert.equal(fetchCalls, 0);

  // Unsafe redirect -> blocked before following
  const ssrfRedirect = await verifier.verify({
    url: "https://jobs.example.com/redirect-ssrf",
    job: dummyJob,
    referenceTime: ref,
    timeoutMs: 2000,
    signal: new AbortController().signal,
  });
  assert.equal(ssrfRedirect.status, "failed");
  assert.equal(ssrfRedirect.errorCode, "invalid-request");
  assert.equal(fetchCalls, 1);

  // 404 -> removed
  const removed = await verifier.verify({
    url: "https://jobs.example.com/removed",
    job: dummyJob,
    referenceTime: ref,
    timeoutMs: 2000,
    signal: new AbortController().signal,
  });
  assert.equal(removed.listingAvailability, "removed");

  // Disallowed content-type -> failed
  const pdf = await verifier.verify({
    url: "https://jobs.example.com/pdf",
    job: dummyJob,
    referenceTime: ref,
    timeoutMs: 2000,
    signal: new AbortController().signal,
  });
  assert.equal(pdf.status, "failed");

  // Valid public JSON-LD page -> verified
  const ok = await verifier.verify({
    url: "https://jobs.example.com/ok",
    job: dummyJob,
    referenceTime: ref,
    timeoutMs: 2000,
    signal: new AbortController().signal,
  });
  assert.equal(ok.status, "verified");
  assert.equal(
    Date.parse(ok.publishedAt),
    Date.parse("2026-12-06T09:30:00.000Z"),
  );
});
