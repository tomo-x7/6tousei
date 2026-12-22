import assert from "node:assert/strict";
import test from "node:test";
import {
  predictQuietTiming,
  quietTimingEligible,
} from "../scripts/quiet-timing.js";

const context = {
  day: 2_000,
  status: "unknown",
  minute: 18 * 60,
  prep: null,
  open: null,
  signup: null,
  afterMorning: false,
  wantsSignup: true,
};
const settings = {
  mode: "hazard",
  width: 60,
  halfLife: 35,
  weekdayWeight: 2,
  minSurviving: 2,
  mix: 1,
};
const history = [1140, 1200, 1215, 1230].map((start, index) => [
  context.day - index - 1,
  { start, signup: start - 30 },
]);

test("未告知の当日18時以降だけを対象にし、準備・営業・記帳の根拠を優先する", () => {
  assert.equal(quietTimingEligible(context), true);
  for (const change of [
    { minute: null },
    { minute: 1079 },
    { prep: 1040 },
    { open: 1200 },
    { signup: 1100 },
    { afterMorning: true },
    { status: "open" },
  ]) {
    assert.equal(quietTimingEligible({ ...context, ...change }), false);
  }
});

test("経過後に観測が2件残る場合だけ補正し、開店と記帳の順序を守る", () => {
  const baseline = { start: 1200, signup: 1120 };
  const result = predictQuietTiming(history, context, baseline, {
    start: settings,
  });
  assert.ok(result.start.minute >= context.minute);
  assert.equal(result.start.n, 4);
  assert.deepEqual(
    predictQuietTiming(history, { ...context, minute: 1225 }, baseline, {
      start: settings,
    }),
    {},
  );
  assert.deepEqual(
    predictQuietTiming(
      history,
      context,
      { start: 1100, signup: 1090 },
      { signup: settings },
    ),
    {},
  );
});
