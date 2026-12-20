import type { PublicationWindow } from "./schema.js";

export function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function isValidIsoCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(raw.trim());
  if (!match) return false;
  return isValidCalendarDate(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  );
}

export function createExactPublicationWindow(
  iso: string,
  originalText?: string,
): PublicationWindow {
  return {
    precision: "exact",
    earliest: iso,
    latest: iso,
    ...(originalText ? { originalText } : {}),
  };
}

export function createDateOnlyPublicationWindow(
  dateOnly: string,
): PublicationWindow | null {
  const trimmed = dateOnly.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  if (
    !isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))
  ) {
    return null;
  }
  const earliest = `${trimmed}T00:00:00Z`;
  const latest = `${trimmed}T23:59:59.999Z`;
  if (!Number.isFinite(Date.parse(earliest))) return null;
  return {
    precision: "date-only",
    earliest,
    latest,
    originalText: trimmed,
  };
}
