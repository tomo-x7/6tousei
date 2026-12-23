import assert from "node:assert/strict";
import test from "node:test";
import { prePrepEligible, predictPrePrep } from "../scripts/pre-prep-timing.js";

const context = {
  day: 2000,
  minute: 1260,
  status: "unknown",
  prepSeen: false,
  hasA: false,
  wantsSignup: true,
};
const hours = { halfLife: 35, weekday: 2, width: 30, minimum: 2, mix: 1 };

test("準備投稿の既読・A呼出・既知時刻があれば準備前モデルの対象外", () => {
  assert.equal(prePrepEligible(context), true);
  for (const state of [
    { prepSeen: true },
    { hasA: true },
    { open: 1290 },
    { signup: 1200 },
    { afterMorning: true },
    { minute: null },
  ]) {
    assert.equal(prePrepEligible({ ...context, ...state }), false);
  }
});

test("その時刻までの履歴のみ使い、開店・記帳が逆転する変更は棄権する", () => {
  const history = [
    [1998, { status: "open", start: 1290, signup: 1280 }],
    [1999, { status: "open", start: 1305, signup: 1295 }],
    [2001, { status: "open", start: 1550, signup: 1480 }],
  ];
  const start = predictPrePrep(
    history,
    context,
    { start: 1275, signup: 1200 },
    { start: hours },
  ).start;
  assert.equal(start.n, 2);
  assert.ok(start.minute < 1350);
  assert.deepEqual(
    predictPrePrep(
      history,
      context,
      { start: 1270, signup: 1265 },
      { signup: hours },
    ),
    {},
  );
});
