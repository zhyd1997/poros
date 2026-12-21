import assert from "node:assert/strict";
import test from "node:test";

import {
  ENTRANCE_SECONDS,
  FLOW_CYCLE_SECONDS,
  flowPhase,
} from "../modules/landing/artwork/geometry.ts";

test("animation timing constants match product spec", () => {
  assert.equal(FLOW_CYCLE_SECONDS, 16);
  assert.ok(ENTRANCE_SECONDS >= 1 && ENTRANCE_SECONDS <= 2.5);
  assert.ok(flowPhase(4) > 0.2 && flowPhase(4) < 0.3);
});