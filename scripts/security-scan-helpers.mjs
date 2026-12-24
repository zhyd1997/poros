import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function validCounts(overrides = {}) {
  return { critical: 0, high: 0, moderate: 0, low: 0, info: 0, ...overrides };
}
