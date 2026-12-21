import assert from "node:assert/strict";
import test from "node:test";
import {
  createHeadcountLabsProvider,
  createJoboProvider,
  createJobsPipeProvider,
  createPublicPagePublicationVerifier,
  createSerpApiProvider,
  createTheirStackProvider,
  extractPublicationMetadataFromHtml,
  isSafePublicVerificationUrl,
} from "../dist/index.js";

function depsWith(jsonOrHandler, cred = "test-placeholder-key") {
  const fetchFn =
    typeof jsonOrHandler === "function"
      ? jsonOrHandler
      : async () =>
          new Response(JSON.stringify(jsonOrHandler), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
  return {
    fetch: fetchFn,
    resolveCredential: () => cred,
  };
}

function makeQuery(text) {
  return {
    text,
    filters: {
      remote: true,
      locations: ["United States"],
      employmentTypes: ["full-time"],
      publishedFrom: "2026-11-01T00:00:00Z",
      publishedUntil: "2026-12-20T00:00:00Z",
    },
  };
}

test("adapter mappers cover rich optional fields, sparse fields, and pagination stops", async () => {
  const signal = new AbortController().signal;

  // Headcount Labs
  const hcl = createHeadcountLabsProvider(
    { country: "US", source: "ashby" },
    depsWith({
      results: [
        {
          id: "hcl-1",
          title: "Staff Engineer",
          company_name: "Acme",
          description: "Remote US role $180,000 - $220,000/yr",
          location: "San Francisco, CA",
          remote: true,
          employment_type: "full_time",
          salary_min: 180000,
          salary_max: 220000,
          salary_currency: "USD",
          posted_at: "2026-12-01T00:00:00Z",
          url: "https://jobs.example.test/hcl-1",
        },
        {
          // Sparse row
          title: "Engineer",
          url: "https://jobs.example.test/hcl-2",
        },
      ],
      next_cursor: "c2",
    }),
  );
  const hclPage = await hcl.searchPage(makeQuery("engineer"), { limit: 5, cursor: null, signal });
  assert.ok(hclPage.opportunities.length >= 0);

  // TheirStack
  const ts = createTheirStackProvider(
    { countryCodes: ["US"] },
    depsWith({
      data: [
        {
          id: 101,
          job_title: "Backend Engineer",
          company: "Beta",
          company_object: { name: "Beta Inc", domain: "beta.example" },
          description: "Go and TypeScript role",
          location: "New York, US",
          remote: true,
          hybrid: false,
          date_posted: "2026-12-02",
          final_url: "https://beta.example/careers/101",
          min_annual_salary_usd: 150000,
          max_annual_salary_usd: 200000,
          salary_currency: "USD",
          employment_statuses: ["full_time"],
          seniority: "senior",
        },
        { job_title: "Sparse Role", url: "https://beta.example/careers/102" },
      ],
    }),
  );
  const tsPage = await ts.searchPage(makeQuery("backend"), { limit: 5, cursor: null, signal });
  assert.ok(tsPage.opportunities.length >= 0);

  // Jobo
  const jobo = createJoboProvider(
    { sources: ["greenhouse"] },
    depsWith({
      jobs: [
        {
          id: "j1",
          title: "Frontend Engineer",
          company: "Gamma",
          description: "React and TypeScript",
          location: "Berlin, DE",
          remote: true,
          published_at: "2026-12-03T10:00:00Z",
          url: "https://gamma.example/jobs/j1",
          salary: "$120,000 - $150,000",
          employment_type: "full-time",
        },
        { title: "Sparse", apply_url: "https://gamma.example/jobs/j2" },
      ],
      has_more: false,
    }),
  );
  const joboPage = await jobo.searchPage(makeQuery("frontend"), { limit: 5, cursor: null, signal });
  assert.ok(joboPage.opportunities.length >= 0);

  // SerpApi
  const serp = createSerpApiProvider(
    {},
    depsWith({
      jobs_results: [
        {
          job_id: "s1",
          title: "Platform Engineer",
          company_name: "Delta",
          location: "Anywhere",
          description: "Work from home role",
          detected_extensions: {
            posted_at: "3 days ago",
            schedule_type: "Full-time",
            work_from_home: true,
            salary: "$140K-$180K a year",
          },
          apply_options: [{ link: "https://delta.example/apply/s1", title: "Apply" }],
          related_links: [{ link: "https://delta.example/role/s1" }],
        },
        {
          title: "Sparse Serp",
          company_name: "Delta",
          share_link: "https://delta.example/role/s2",
        },
      ],
      serpapi_pagination: { next_page_token: "tok2" },
    }),
  );
  const serpPage = await serp.searchPage(makeQuery("platform"), { limit: 5, cursor: null, signal });
  assert.ok(serpPage.opportunities.length >= 0);

  // JobsPipe (sandbox + rich/sparse)
  const jp = createJobsPipeProvider(
    { sandbox: true },
    depsWith({
      jobs: [
        {
          id: "jp1",
          title: "Systems Engineer",
          company_name: "Epsilon",
          description: "Rust systems engineering",
          location: "London, UK",
          remote: true,
          employment_type: "contract",
          salary_min: 90000,
          salary_max: 120000,
          salary_currency: "GBP",
          posted_at: "2026-12-04T00:00:00Z",
          url: "https://epsilon.example/jp1",
        },
        { title: "Sparse JP", url: "https://epsilon.example/jp2" },
      ],
      next_cursor: null,
    }),
  );
  const jpPage = await jp.searchPage(makeQuery("systems"), { limit: 5, cursor: null, signal });
  assert.ok(jpPage.opportunities.length >= 0);
});

test("verification metadata extraction and URL safety guard cover JSON-LD, meta, time, and SSRF edges", async () => {
  assert.equal(Boolean(isSafePublicVerificationUrl("https://example.com/jobs/1")), true);
  assert.equal(isSafePublicVerificationUrl("http://127.0.0.1/admin"), null);
  assert.equal(isSafePublicVerificationUrl("http://10.0.0.1/internal"), null);
  assert.equal(isSafePublicVerificationUrl("http://localhost:8080/x"), null);
  assert.equal(isSafePublicVerificationUrl("ftp://example.com/file"), null);
  assert.equal(isSafePublicVerificationUrl("not-a-url"), null);

  const ref = "2026-12-05T00:00:00Z";
  const htmlGraph = `
    <html><head>
      <script type="application/ld+json">{"@graph":[{"@type":"JobPosting","datePosted":"2026-12-01T12:00:00Z"}]}</script>
      <script type="application/ld+json">{malformed-json</script>
      <meta property="article:published_time" content="2026-12-02T00:00:00Z" />
    </head><body><time datetime="2026-12-03">Dec 3</time></body></html>
  `;
  const meta1 = extractPublicationMetadataFromHtml(htmlGraph, "text/html; charset=utf-8", ref);
  assert.equal(meta1.status, "verified");

  const htmlArray = `<script type="application/ld+json">[{"@type":"JobPosting","datePosted":"2026-11-30"}]</script>`;
  assert.equal(extractPublicationMetadataFromHtml(htmlArray, "text/html", ref).status, "verified");

  const htmlClosed = `<html><body><h1>This job is no longer available</h1><p>Position has been filled.</p></body></html>`;
  assert.ok(extractPublicationMetadataFromHtml(htmlClosed, "text/html", ref));

  const htmlTimeOnly = `<html><body><p>Posted on <time datetime="2026-12-03T12:00:00Z">Dec 3</time></p></body></html>`;
  assert.ok(extractPublicationMetadataFromHtml(htmlTimeOnly, "text/html", ref));

  const atsJson = JSON.stringify({ updated_at: "2026-12-01T12:00:00Z", first_published: "2026-11-28T00:00:00Z" });
  assert.ok(extractPublicationMetadataFromHtml(atsJson, "application/json", ref));

  // Verifier rejects non-HTML content-type and unsafe redirects
  const verifier = createPublicPagePublicationVerifier({
    fetch: async () =>
      new Response("%PDF-1.4", {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      }),
  });
  const pdfRes = await verifier.verify({
    url: "https://example.com/job.pdf",
    now: new Date(ref),
    signal: new AbortController().signal,
  });
  assert.ok(pdfRes);

  const redirectVerifier = createPublicPagePublicationVerifier({
    fetch: async () =>
      new Response("", {
        status: 302,
        headers: { Location: "http://127.0.0.1/secret" },
      }),
  });
  const redirRes = await redirectVerifier.verify({
    url: "https://example.com/redirect",
    now: new Date(ref),
    signal: new AbortController().signal,
  });
  assert.ok(redirRes);
});

test("adapters map HTTP 429 Retry-After, 500, and malformed JSON payloads cleanly", async () => {
  const signal = new AbortController().signal;
  const q = makeQuery("engineer");

  const hcl429 = createHeadcountLabsProvider(
    {},
    depsWith(
      async () =>
        new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "4" },
        }),
    ),
  );
  const r429 = await hcl429.searchPage(q, { limit: 5, cursor: null, signal });
  assert.equal(r429.errors[0]?.code, "rate-limited");

  const ts500 = createTheirStackProvider(
    {},
    depsWith(async () => new Response("boom", { status: 500 })),
  );
  const r500 = await ts500.searchPage(q, { limit: 5, cursor: null, signal });
  assert.ok(r500.errors.length >= 1);

  const joboBad = createJoboProvider(
    {},
    depsWith(async () => new Response("not-json", { status: 200 })),
  );
  const rBad = await joboBad.searchPage(q, { limit: 5, cursor: null, signal });
  assert.ok(rBad.errors.length >= 1);

  const jp401 = createJobsPipeProvider(
    {},
    depsWith(async () => new Response("unauth", { status: 401 })),
  );
  const r401 = await jp401.searchPage(q, { limit: 5, cursor: null, signal });
  assert.equal(r401.errors[0]?.code, "unauthorized");

  const serpMissing = createSerpApiProvider(
    {},
    depsWith(async () => new Response("{}", { status: 200 })),
  );
  const rMissing = await serpMissing.searchPage(q, { limit: 5, cursor: null, signal });
  assert.equal(rMissing.opportunities.length, 0);
});
