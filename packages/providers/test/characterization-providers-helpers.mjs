import { classifyCandidate } from "../dist/index.js";

export const NOW = new Date("2026-12-01T12:00:00Z");
export const NOW_ISO = NOW.toISOString();

export function classify(url, title, text = "") {
  return classifyCandidate({ url: new URL(url), title, text });
}
