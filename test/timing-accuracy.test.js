import test from "node:test";
import assert from "node:assert/strict";
import {
  improvesTiming,
  minimizeTimingLoss,
  timingAccuracy,
} from "../scripts/timing-accuracy.js";

test("P95が悪化してもMAEと30分以内率が改善する候補を残す", () => {
  const baseline = timingAccuracy([15, 31, 31, 31]);
  const candidate = timingAccuracy([0, 0, 0, 65]);
  assert.ok(candidate.p95 > baseline.p95);
  assert.ok(improvesTiming(candidate, baseline));
  assert.equal(
    improvesTiming(timingAccuracy([0, 31, 31, 31]), candidate),
    false,
  );
  assert.equal(improvesTiming(candidate, candidate), false);
});

test("30分ちょうどを的中に数え、分布から誤差と的中を両立する時刻を選ぶ", () => {
  assert.equal(timingAccuracy([30, 31]).within30, 1);
  const points = [
    { minute: 90, weight: 3 },
    { minute: 115, weight: 2 },
    { minute: 150, weight: 3 },
  ];
  assert.equal(minimizeTimingLoss(points, { from: 90, to: 150 }), 120);
  assert.equal(minimizeTimingLoss([], { from: 90, to: 150 }), null);
});
