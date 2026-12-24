import { readFileSync } from "node:fs";
import { environmentCredentialResolver } from "@workspace/providers";

export const load = (name) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
export const query = { text: "frontend engineer", filters: {} };
export const ctx = {
  limit: 10,
  cursor: null,
  signal: new AbortController().signal,
};
export const now = () => new Date("2026-05-01T00:00:00Z");
export const sentinel = "test-only-credential";
export const deps = {
  now,
  resolveCredential: environmentCredentialResolver({ EXA_API_KEY: sentinel }),
};
export function search(adapter) {
  return adapter.searchPage(query, ctx);
}
