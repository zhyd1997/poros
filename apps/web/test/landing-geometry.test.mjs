import assert from "node:assert/strict";
import test from "node:test";

import {
  FLOW_CYCLE_SECONDS,
  buildParticleGeometry,
  flowPhase,
  getPSegments,
  sampleParticlePosition,
} from "../modules/landing/artwork/geometry.ts";

test("p-shape geometry is deterministic for identical inputs", () => {
  const a = buildParticleGeometry(400, 300, 120);
  const b = buildParticleGeometry(400, 300, 120);
  assert.equal(a.particleCount, 120);
  assert.equal(a.curveIndex[0], b.curveIndex[0]);
  assert.equal(a.baseOffset[10], b.baseOffset[10]);
  assert.equal(a.colorMix[20], b.colorMix[20]);
});

test("segments and flow phase wrap on a fixed cycle", () => {
  assert.ok(getPSegments().length >= 8);
  assert.equal(flowPhase(0), 0);
  assert.equal(flowPhase(FLOW_CYCLE_SECONDS), 0);
  const mid = flowPhase(FLOW_CYCLE_SECONDS / 2);
  assert.ok(mid > 0.49 && mid < 0.51);
});

test("particle samples stay inside layout bounds", () => {
  const geometry = buildParticleGeometry(320, 240, 200);
  for (let i = 0; i < 50; i += 1) {
    const pos = sampleParticlePosition(geometry, i, 0.2);
    assert.ok(pos.x >= 0 && pos.x <= 320);
    assert.ok(pos.y >= 0 && pos.y <= 240);
  }
});