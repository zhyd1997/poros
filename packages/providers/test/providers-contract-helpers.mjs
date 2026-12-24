import { readFileSync } from "node:fs";

export const load = (name) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
export const now = () => new Date("2026-05-01T00:00:00Z");
export const sentinel = "test-only-provider-secret";
export const baseCtx = {
  limit: 10,
  cursor: null,
  signal: new AbortController().signal,
};
