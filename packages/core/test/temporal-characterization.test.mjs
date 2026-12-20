import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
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

const fixture = JSON.parse(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "fixtures/temporal-characterization.json",
    ),
    "utf8",
  ),
);

test("characterization: relative publication windows match recorded phrases", () => {
  for (const row of fixture.relative) {
    assert.deepEqual(
      deriveRelativeTemporalWindow(row.phrase, row.referenceMs, row.options),
      row.window,
      JSON.stringify({ phrase: row.phrase, options: row.options ?? null }),
    );
  }
});

test("characterization: calendar, offset, and window constructors stay stable", () => {
  for (const row of fixture.calendar) {
    assert.equal(isValidIsoCalendarDate(row.value), row.valid, row.value);
  }
  for (const row of fixture.offsets) {
    assert.equal(
      parseTimeZoneOffsetMinutes(row.value),
      row.minutes,
      String(row.value),
    );
  }
  assert.deepEqual(
    createDateOnlyPublicationWindow("2026-12-09"),
    fixture.windows.dateOnly,
  );
  assert.deepEqual(
    createExactPublicationWindow("2026-12-09T12:00:00.000Z"),
    fixture.windows.exact,
  );
  assert.deepEqual(
    createDateOnlyPublicationWindow("2026-02-30"),
    fixture.windows.invalidDateOnly,
  );
});

test("characterization: resolve, reconcile, and evaluate outputs stay stable", () => {
  const jobs = {
    exact: {
      title: "Engineer",
      publishedAt: "2026-12-09T12:00:00.000Z",
      publishedWindow: createExactPublicationWindow("2026-12-09T12:00:00.000Z"),
      fieldStates: { publishedAt: "confirmed" },
      sources: [],
    },
    "date-only": {
      title: "Engineer",
      publishedAt: "2026-12-09",
      publishedWindow: createDateOnlyPublicationWindow("2026-12-09"),
      fieldStates: { publishedAt: "confirmed" },
      sources: [],
    },
    "relative-evidence": {
      title: "Engineer",
      publishedAt: null,
      sources: [
        {
          provider: "mock",
          retrievedAt: "2026-12-10T12:00:00.000Z",
          evidence: [
            { field: "source_timezone", excerpt: "UTC+8", status: "confirmed" },
            {
              field: "relative_posted_at",
              excerpt: "昨天",
              status: "inferred",
            },
          ],
        },
      ],
    },
    "unknown-published": {
      title: "Engineer",
      publishedAt: "2026-12-01T00:00:00.000Z",
      fieldStates: { publishedAt: "unknown" },
      sources: [],
    },
  };
  for (const row of fixture.resolved) {
    assert.deepEqual(
      resolveJobPublicationWindow(
        jobs[row.name],
        fixture.referenceMs,
        row.state,
      ),
      row.resolved,
      row.name,
    );
  }
  assert.deepEqual(
    reconcilePublicationTemporal(
      [
        {
          title: "A",
          publishedAt: "2026-12-09T12:00:00.000Z",
          fieldStates: { publishedAt: "confirmed" },
          sources: [],
        },
        {
          title: "A",
          publishedAt: "2026-12-09T12:00:00.000Z",
          fieldStates: { publishedAt: "confirmed" },
          sources: [],
        },
      ],
      fixture.referenceMs,
    ),
    fixture.reconciled.agree,
  );
  assert.deepEqual(
    reconcilePublicationTemporal(
      [
        {
          title: "A",
          publishedAt: "2026-12-08T12:00:00.000Z",
          fieldStates: { publishedAt: "confirmed" },
          sources: [],
        },
        {
          title: "A",
          publishedAt: "2026-12-09T12:00:00.000Z",
          fieldStates: { publishedAt: "confirmed" },
          sources: [],
        },
      ],
      fixture.referenceMs,
    ),
    fixture.reconciled.conflict,
  );
  assert.deepEqual(
    [
      evaluatePublicationWindow(
        createExactPublicationWindow("2026-12-09T12:00:00.000Z"),
        "confirmed",
        Date.parse("2026-12-09T00:00:00.000Z"),
        Date.parse("2026-12-10T00:00:00.000Z"),
      ),
      classifyTemporalStatus(
        createDateOnlyPublicationWindow("2026-12-09"),
        "confirmed",
        Date.parse("2026-12-08T12:00:00.000Z"),
        Date.parse("2026-12-10T12:00:00.000Z"),
      ),
    ],
    fixture.evaluation,
  );
});
