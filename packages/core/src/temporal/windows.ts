import type { PublicationWindow } from "./schema.js";

export function windowBoundsMs(win: PublicationWindow): {
  earliest: number;
  latest: number;
} | null {
  if (win.precision === "unknown") return null;
  if (win.earliest === null && win.latest === null) return null;
  const earliest = win.earliest !== null ? Date.parse(win.earliest) : -Infinity;
  const latest = win.latest !== null ? Date.parse(win.latest) : Infinity;
  if (Number.isNaN(earliest) || Number.isNaN(latest) || earliest > latest) {
    return null;
  }
  return { earliest, latest };
}

export function intersectPublicationWindows(
  windows: PublicationWindow[],
): PublicationWindow | null {
  let maxEarliest = -Infinity;
  let minLatest = Infinity;
  let precision: PublicationWindow["precision"] = "approximate";
  const texts: string[] = [];

  for (const win of windows) {
    const bounds = windowBoundsMs(win);
    if (!bounds) return null;
    if (bounds.earliest > maxEarliest) maxEarliest = bounds.earliest;
    if (bounds.latest < minLatest) minLatest = bounds.latest;
    if (win.precision === "exact") precision = "exact";
    else if (win.precision === "date-only" && precision !== "exact")
      precision = "date-only";
    else if (win.precision === "relative" && precision === "approximate")
      precision = "relative";
    if (win.originalText && !texts.includes(win.originalText)) {
      texts.push(win.originalText);
    }
  }
  if (maxEarliest > minLatest) return null;
  const originalText = texts.length
    ? texts.sort().join("; ").slice(0, 128)
    : undefined;
  return {
    precision,
    earliest: Number.isFinite(maxEarliest)
      ? new Date(maxEarliest).toISOString()
      : null,
    latest: Number.isFinite(minLatest)
      ? new Date(minLatest).toISOString()
      : null,
    ...(originalText ? { originalText } : {}),
  };
}
