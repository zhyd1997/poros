import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeCorrelationId } from "../dist/index.js";

test("sanitizeCorrelationId accepts UUID and opaque tokens and rejects unsafe values", () => {
  assert.equal(
    sanitizeCorrelationId("550e8400-e29b-41d4-a716-446655440000"),
    "550e8400-e29b-41d4-a716-446655440000",
  );
  assert.equal(sanitizeCorrelationId("  req_ABC-123  "), "req_ABC-123");
  assert.equal(sanitizeCorrelationId(null), undefined);
  assert.equal(sanitizeCorrelationId(undefined), undefined);
  assert.equal(sanitizeCorrelationId(12), undefined);
  assert.equal(sanitizeCorrelationId(""), undefined);
  assert.equal(sanitizeCorrelationId("short"), undefined);
  assert.equal(sanitizeCorrelationId("bad token"), undefined);
  assert.equal(sanitizeCorrelationId("a".repeat(129)), undefined);
  assert.equal(sanitizeCorrelationId("token/with/slash"), undefined);
});
