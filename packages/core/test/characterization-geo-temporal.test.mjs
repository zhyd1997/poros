import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyTemporalStatus,
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  deriveRelativeTemporalWindow,
  evaluateGeoOutcome,
  evaluatePublicationWindow,
  normalizeCountryCode,
  normalizeRegionCode,
  parseTimeZoneOffsetMinutes,
  reconcileGeoEligibility,
  reconcilePublicationTemporal,
  resolveJobPublicationWindow,
} from "../dist/index.js";

const REF_MS = Date.parse("2026-12-10T12:00:00Z");

function makeJob(overrides = {}) {
  return {
    title: "Engineer",
    company: null,
    excerpt: null,
    locations: null,
    remoteEligible: null,
    geoRestrictions: null,
    employmentTypes: null,
    salary: null,
    requiredSkills: null,
    publishedAt: null,
    updatedAt: null,
    applicationUrl: null,
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: null,
    language: null,
    sources: [
      {
        provider: "mock",
        postingId: "1",
        url: "https://example.com/1",
        retrievedAt: "2026-12-10T12:00:00Z",
        evidence: [],
      },
    ],
    ...overrides,
  };
}

test("geography keeps distinct territories separate, respects exclusions, and reconciles conflicts deterministically", () => {
  assert.equal(normalizeCountryCode("mainland china"), "CN");
  assert.equal(normalizeCountryCode("hong kong"), "HK");
  assert.equal(normalizeCountryCode("taiwan"), "TW");
  assert.equal(normalizeRegionCode("asia-pacific"), "APAC");
  assert.equal(normalizeRegionCode("european union"), "EU");

  const worldwideExceptUs = makeJob({
    geoRestrictions: ["Worldwide (except US, CN)"],
    fieldStates: { geoRestrictions: "confirmed" },
  });
  assert.equal(evaluateGeoOutcome(["US"], worldwideExceptUs), "mismatch");
  assert.equal(evaluateGeoOutcome(["CN"], worldwideExceptUs), "mismatch");
  assert.equal(evaluateGeoOutcome(["HK"], worldwideExceptUs), "match");
  assert.equal(evaluateGeoOutcome(["TW"], worldwideExceptUs), "match");
  assert.equal(
    evaluateGeoOutcome(["Worldwide"], worldwideExceptUs),
    "uncertain",
  );

  const apacJob = makeJob({
    geoEligibility: {
      worldwide: false,
      allowedCountries: [],
      allowedRegions: ["APAC"],
      excludedCountries: [],
      originalWording: ["APAC remote"],
    },
    fieldStates: { geoRestrictions: "inferred" },
  });
  assert.equal(evaluateGeoOutcome(["CN"], apacJob), "uncertain");
  assert.equal(evaluateGeoOutcome(["APAC"], apacJob), "match");

  const confirmedUs = makeJob({
    geoEligibility: {
      worldwide: false,
      allowedCountries: ["US"],
      allowedRegions: [],
      excludedCountries: [],
      originalWording: ["US only"],
    },
    fieldStates: { geoRestrictions: "confirmed" },
  });
  const inferredWw = makeJob({
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: [],
      originalWording: ["Worldwide"],
    },
    fieldStates: { geoRestrictions: "inferred" },
  });
  const rec = reconcileGeoEligibility([confirmedUs, inferredWw]);
  assert.equal(rec.state, "inferred");
  assert.deepEqual(rec.geoEligibility.allowedCountries, ["US"]);
  assert.ok(rec.extraEvidence.some((e) => e.status === "conflicting"));

  const exclUs = makeJob({
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["US"],
      originalWording: ["Worldwide except US"],
    },
    fieldStates: { geoRestrictions: "confirmed" },
  });
  const exclCn = makeJob({
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except CN"],
    },
    fieldStates: { geoRestrictions: "confirmed" },
  });
  assert.equal(reconcileGeoEligibility([exclUs, exclCn]).state, "conflicting");
});

test("temporal helpers preserve timezone uncertainty, relative windows, reconciliation, and classification", () => {
  assert.equal(parseTimeZoneOffsetMinutes("UTC+8"), 480);
  assert.equal(parseTimeZoneOffsetMinutes("-05:00"), -300);
  assert.equal(parseTimeZoneOffsetMinutes(9999), null);

  const todayUnknown = deriveRelativeTemporalWindow("today", REF_MS);
  assert.equal(todayUnknown.precision, "approximate");
  const todayUtc8 = deriveRelativeTemporalWindow("今天", REF_MS, {
    timeZoneOffset: 480,
  });
  assert.equal(todayUtc8.precision, "relative");

  const yesterdayUnknown = deriveRelativeTemporalWindow("yesterday", REF_MS);
  assert.equal(yesterdayUnknown.precision, "approximate");
  assert.equal(
    yesterdayUnknown.earliest,
    new Date(REF_MS - 2 * 86_400_000).toISOString(),
  );

  const older = deriveRelativeTemporalWindow("30+ days ago", REF_MS);
  assert.equal(older.precision, "approximate");
  assert.equal(older.earliest, null);

  const daysAgo = deriveRelativeTemporalWindow("2 days ago", REF_MS);
  assert.equal(daysAgo.precision, "relative");
  const zhDaysAgo = deriveRelativeTemporalWindow("2天前", REF_MS);
  assert.equal(zhDaysAgo.earliest, daysAgo.earliest);

  const dateOnly = createDateOnlyPublicationWindow("2026-12-05");
  assert.equal(
    evaluatePublicationWindow(
      dateOnly,
      "confirmed",
      Date.parse("2026-12-01T00:00:00Z"),
      Date.parse("2026-12-10T23:59:59Z"),
    ),
    "confirmed-match",
  );
  assert.equal(
    classifyTemporalStatus(
      dateOnly,
      "confirmed",
      Date.parse("2026-12-05T12:00:00Z"),
      null,
    ),
    "possibly-in-window",
  );

  const resolvedExact = resolveJobPublicationWindow(
    makeJob({
      publishedAt: "2026-12-10T12:00:00Z",
      fieldStates: { publishedAt: "confirmed" },
    }),
    REF_MS,
    "confirmed",
  );
  assert.deepEqual(
    resolvedExact.window,
    createExactPublicationWindow("2026-12-10T12:00:00Z"),
  );

  const rec = reconcilePublicationTemporal(
    [
      makeJob({
        publishedAt: "2026-12-05T00:00:00Z",
        publishedWindow: dateOnly,
        fieldStates: { publishedAt: "confirmed" },
      }),
      makeJob({
        publishedAt: "2026-12-05T10:00:00Z",
        fieldStates: { publishedAt: "inferred" },
      }),
    ],
    REF_MS,
  );
  assert.equal(rec.publishedAt, "2026-12-05T10:00:00Z");
  assert.equal(rec.state, "confirmed");
});
