import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { classifyCandidate } from "@workspace/providers";

const cases = JSON.parse(
  readFileSync(
    new URL("./fixtures/classify-candidate.json", import.meta.url),
    "utf8",
  ),
);

test("classifyCandidate preserves ordered deterministic decisions", () => {
  for (const entry of cases) {
    const actual = classifyCandidate({
      url: new URL(entry.url),
      title: entry.title,
      text: entry.text,
    });
    assert.deepEqual(actual, entry.expected, entry.url + " :: " + entry.title);
  }
});
