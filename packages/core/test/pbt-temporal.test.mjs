import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  classifyTemporalStatus,
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  deriveRelativeTemporalWindow,
  evaluatePublicationWindow,
  isValidIsoCalendarDate,
  parseTimeZoneOffsetMinutes,
  reconcilePublicationTemporal,
  resolveJobPublicationWindow,
} from "@workspace/core";
import { assertSyncProperty, makeSyntheticJob } from "./pbt-helpers.mjs";

const REF_MS = Date.parse("2026-12-10T12:00:00.000Z");

test("PBT temporal: leap years, month boundaries, and invalid calendar dates are validated accurately", () => {
  const arbCalendar = fc.record({
    year: fc.integer({ min: 1970, max: 2100 }),
    month: fc.integer({ min: 1, max: 14 }),
    day: fc.integer({ min: 0, max: 33 }),
  });

  assertSyncProperty(
    fc.property(arbCalendar, ({ year, month, day }) => {
      const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      const daysInMonth = [
        0,
        31,
        isLeap ? 29 : 28,
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
      ];
      const expectedValid =
        month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth[month];

      assert.equal(isValidIsoCalendarDate(iso), expectedValid);

      const win = createDateOnlyPublicationWindow(iso);
      if (expectedValid) {
        assert.ok(win !== null, `Expected valid date-only window for ${iso}`);
        assert.equal(win.precision, "date-only");
        assert.ok(
          Date.parse(win.earliest) <= Date.parse(win.latest),
          "Date-only window earliest must be <= latest",
        );
      } else {
        assert.equal(win, null, `Invalid date ${iso} must return null window`);
      }
    }),
    { seedOffset: 401, numRuns: 120 },
  );
});

test("PBT temporal: UTC offset parsing handles valid offsets and rejects out-of-range/malformed offsets", () => {
  const arbOffset = fc.record({
    sign: fc.constantFrom("+", "-"),
    hours: fc.integer({ min: 0, max: 23 }),
    minutes: fc.integer({ min: 0, max: 70 }),
  });

  assertSyncProperty(
    fc.property(arbOffset, ({ sign, hours, minutes }) => {
      const str = `${sign}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
      const parsed = parseTimeZoneOffsetMinutes(str);
      const totalMinutes = (sign === "+" ? 1 : -1) * (hours * 60 + minutes);
      const valid =
        minutes <= 59 && totalMinutes >= -12 * 60 && totalMinutes <= 14 * 60;
      if (valid) {
        const expected = totalMinutes === 0 ? 0 : totalMinutes;
        assert.equal(parsed, expected, `Unexpected offset minutes for ${str}`);
      } else {
        assert.equal(
          parsed,
          null,
          `Out-of-range offset ${str} must return null`,
        );
      }
    }),
    { seedOffset: 402, numRuns: 100 },
  );
});

test("PBT temporal: publication window boundary classification is sound and consistent across exact timestamps and date-only windows", () => {
  const arbTimestamps = fc.record({
    pubMs: fc.integer({
      min: Date.parse("2025-01-01T00:00:00.000Z"),
      max: Date.parse("2027-01-01T00:00:00.000Z"),
    }),
    fromOffsetMs: fc.integer({ min: -86_400_000 * 10, max: 86_400_000 * 10 }),
    spanMs: fc.integer({ min: 0, max: 86_400_000 * 14 }),
  });

  assertSyncProperty(
    fc.property(arbTimestamps, ({ pubMs, fromOffsetMs, spanMs }) => {
      const fromMs = pubMs + fromOffsetMs;
      const untilMs = fromMs + spanMs;
      const iso = new Date(pubMs).toISOString();
      const exactWin = createExactPublicationWindow(iso);

      const status = classifyTemporalStatus(
        exactWin,
        "confirmed",
        fromMs,
        untilMs,
      );
      const evalResult = evaluatePublicationWindow(
        exactWin,
        "confirmed",
        fromMs,
        untilMs,
      );

      const inside = pubMs >= fromMs && pubMs <= untilMs;
      if (inside) {
        assert.equal(status, "verified-in-window");
        assert.equal(evalResult, "confirmed-match");
      } else {
        assert.equal(status, "verified-outside-window");
        assert.equal(evalResult, "confirmed-mismatch");
      }

      // Missing / unknown timestamps never claim confirmed match or mismatch.
      const unknownEval = evaluatePublicationWindow(
        { precision: "unknown", earliest: null, latest: null },
        "unknown",
        fromMs,
        untilMs,
      );
      assert.equal(unknownEval, "unknown");
    }),
    { seedOffset: 403, numRuns: 100 },
  );
});

test("PBT temporal: relative temporal windows and conflicting temporal evidence never fabricate certainty or throw on invalid timestamps", () => {
  const arbRelative = fc.record({
    amount: fc.integer({ min: 1, max: 30 }),
    unit: fc.constantFrom("hours", "days", "weeks"),
    offsetMinutes: fc.integer({ min: -720, max: 840 }),
  });

  assertSyncProperty(
    fc.property(arbRelative, ({ amount, unit, offsetMinutes }) => {
      const phrase = `${amount} ${unit} ago`;
      const derived = deriveRelativeTemporalWindow(phrase, REF_MS, {
        timeZoneOffset: offsetMinutes,
      });
      assert.ok(derived !== null, `Expected relative window for "${phrase}"`);
      assert.ok(
        Date.parse(derived.earliest) <= Date.parse(derived.latest),
        "Relative window earliest must be <= latest",
      );
      assert.ok(
        Date.parse(derived.latest) <= REF_MS + 86_400_000,
        "Relative window latest must not exceed reference time + 1 day tolerance",
      );
    }),
    { seedOffset: 404, numRuns: 80 },
  );

  const arbInvalidAndConflicting = fc.record({
    badDate: fc.constantFrom(
      "",
      "not-a-date",
      "2025-02-29T12:00:00Z",
      "2026-13-45",
      null,
    ),
    dayA: fc.integer({ min: 1, max: 10 }),
    dayB: fc.integer({ min: 15, max: 28 }),
  });

  assertSyncProperty(
    fc.property(arbInvalidAndConflicting, ({ badDate, dayA, dayB }) => {
      // Invalid or missing timestamp resolves safely without throwing.
      const invalidJob = makeSyntheticJob("prov-a", "bad-ts", {
        publishedAt: badDate,
      });
      const resolved = resolveJobPublicationWindow(
        invalidJob,
        REF_MS,
        badDate ? "confirmed" : "unknown",
      );
      assert.equal(resolved.window.precision, "unknown");

      // Disjoint confirmed publication dates reconcile to conflicting, never fabricating confirmed certainty.
      const dateA = `2026-11-${String(dayA).padStart(2, "0")}T12:00:00.000Z`;
      const dateB = `2026-11-${String(dayB).padStart(2, "0")}T12:00:00.000Z`;
      const recA = makeSyntheticJob("prov-a", "1", {
        publishedAt: dateA,
        fieldStates: { publishedAt: "confirmed" },
      });
      const recB = makeSyntheticJob("prov-b", "2", {
        publishedAt: dateB,
        fieldStates: { publishedAt: "confirmed" },
      });
      const reconciled = reconcilePublicationTemporal([recA, recB], REF_MS);
      assert.equal(reconciled.state, "conflicting");
      assert.equal(reconciled.publishedAt, null);
    }),
    { seedOffset: 405, numRuns: 60 },
  );
});
