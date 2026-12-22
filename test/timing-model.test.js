import assert from "node:assert/strict";
import test from "node:test";
import { forecast } from "../apps/worker/src/forecast.js";
import { menuTypes, predictTiming } from "../apps/worker/src/timing-model.js";
import { timingCandidate } from "../apps/worker/src/tuning.js";

const day = 2_000;
const history = [1080, 1085, 1090, 1380, 1385].map((start, i) => [
  day - i - 1,
  { status: "open", start, signup: start - 30 },
]);

const context = {
  day,
  open: null,
  signup: null,
  prep: null,
  wantsSignup: true,
  wantsMenu: false,
};

test("未告知の時刻分布を当日経過で条件付ける", () => {
  const early = predictTiming(
    history,
    { ...context, minute: 720 },
    timingCandidate,
  );
  const late = predictTiming(
    history,
    { ...context, minute: 1320 },
    timingCandidate,
  );
  assert.ok(early.start.minute < 1320);
  assert.ok(late.start.minute >= 1320);
  assert.equal(late.start.n, 2);
});

test("既知の開店や記帳を維持し、時間差からもう一方を推定する", () => {
  const open = predictTiming(
    history,
    { ...context, open: 1140, minute: 1000 },
    timingCandidate,
  );
  assert.equal(open.start, undefined);
  assert.equal(open.signup.minute, 1110);
  const signup = predictTiming(
    history,
    { ...context, signup: 1120, wantsSignup: false, minute: 1120 },
    timingCandidate,
  );
  assert.equal(signup.start.minute, 1150);
  assert.equal(signup.signup, undefined);
});

test("表記揺れを系統にまとめ、営業告知済みのメニュー候補は従来方式を使う", () => {
  assert.deepEqual(menuTypes("煮干しらーめん・にぼしそば・味噌つけ麺"), [
    "煮干し系",
    "つけ麺",
  ]);
  const post = (date, text, id = date) => ({
    account: "menya6tousei",
    id,
    createdAt: date + "T18:00:00+09:00",
    text,
  });
  const posts = [
    post("2026-12-10", "19時から\n味噌らーめん"),
    post("2026-12-11", "19時から\n味噌らーめん"),
    post("2026-12-12", "19時から\n味噌らーめん"),
  ];
  const now = new Date("2026-12-13T18:30:00+09:00");
  const options = { timingModel: timingCandidate };
  assert.match(forecast(posts, now, options)[0].menu, /^候補：味噌系/);
  const confirmed = forecast(
    [...posts, post("2026-12-13", "19時から")],
    now,
    options,
  )[0];
  assert.equal(confirmed.start, 19 * 60);
  assert.equal(confirmed.estimatedStart, false);
  assert.match(confirmed.menu, /^候補：味噌らーめん/);
});
