import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntime } from "../dist/index.js";
test("profile discovery, validation and execution share bounded fixture presets", async () => {
  const runtime = createAgentRuntime({ executionConfig: { mode: "fixture" } });
  assert.deepEqual(
    runtime.getCapabilities().profiles.map((p) => p.name),
    ["quick", "standard", "deep"],
  );
  for (const profile of ["quick", "standard", "deep"]) {
    const input = { query: "Frontend", profile };
    const validation = await runtime.validateRequest(input);
    assert.equal(validation.valid, true);
    const result = await runtime.search(input);
    assert.ok(
      result.metadata.usage.requests <=
        validation.effectiveLimits.totalRequestBudget,
    );
  }
  for (const input of [
    { profile: "slow" },
    { profile: "quick", execution: { totalRequestBudget: 2 } },
    { profile: "quick", providers: ["exa"] },
    {},
  ]) {
    const args = { query: "Frontend", ...input };
    assert.equal((await runtime.validateRequest(args)).valid, false);
    await assert.rejects(runtime.search(args));
  }
});
