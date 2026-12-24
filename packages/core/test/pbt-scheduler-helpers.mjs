import fc from "fast-check";

export const arbProviderScript = fc.record({
  latencyMs: fc.integer({ min: 0, max: 120 }),
  pages: fc.integer({ min: 1, max: 5 }),
  failureMode: fc.constantFrom(
    "none",
    "retryable-once",
    "always-timeout",
    "throw-once",
    "rate-limit-hard",
    "unauthorized",
    "repeated-cursor",
  ),
  plannedScopes: fc.integer({ min: 0, max: 3 }),
});
