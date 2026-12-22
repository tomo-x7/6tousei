import test from "node:test";
import assert from "node:assert/strict";
import { forecast } from "../apps/worker/src/forecast.js";
import { timingCandidate } from "../apps/worker/src/tuning.js";

const now = new Date("2026-12-10T21:20:00+09:00");
const post = (time, text, account = "menya6tousei") => ({
  id: account + time,
  account,
  text,
  createdAt: new Date("2026-12-10T" + time + ":00+09:00").toISOString(),
});
const call = (time, block) =>
  post(time, block + "の方どうぞ！", "oyobidashi6star");
const infer = (...posts) =>
  forecast(posts, now, {
    timingModel: timingCandidate,
    useCallOpening: true,
  })[0];

test("当日A枠からの開店推定は公式時刻を優先し、推定と明記する", () => {
  const a = call("21:00", "A");
  const b = call("21:10", "B");
  const result = infer(a, b);
  assert.equal(result.start, 1260);
  assert.equal(result.estimatedStart, true);
  assert.equal(result.startSource, "firstCall");
  assert.equal(result.samples.starts, 0);
  assert.match(result.reason, /A枠の呼出時刻から開店を推定/);
  const published = infer(a, b, post("21:15", "21:25から営業します"));
  assert.equal(published.start, 1285);
  assert.equal(published.estimatedStart, false);
  assert.equal(published.startSource, undefined);
});

test("記帳との矛盾や記号の一巡があればA枠を開店の根拠に使わない", () => {
  const a = call("21:00", "A");
  assert.equal(infer(a, post("21:15", "21:20から記帳")).startSource, undefined);
  assert.equal(
    infer(a, call("21:07", "B"), call("21:10", "A")).startSource,
    undefined,
  );
});

test("夕方の準備後から呼出または開店告知まで開店の目安幅を出す", () => {
  const options = {
    timingModel: timingCandidate,
    useCallOpening: true,
    showPrepOpeningRange: true,
  };
  const prep = post("21:00", "準備中です");
  const [estimate, tomorrow] = forecast([prep], now, options);
  assert.equal(estimate.estimatedStart, true);
  assert.deepEqual(estimate.startRange, {
    from: estimate.start - 45,
    to: estimate.start + 60,
  });
  assert.equal(tomorrow.startRange, undefined);
  assert.equal(forecast([], now, options)[0].startRange, undefined);
  const aiOnly = {
    ...post("21:00", "いま取りかかってます"),
    hints: { preparing: true },
  };
  assert.equal(forecast([aiOnly], now, options)[0].startRange, undefined);
  assert.equal(
    forecast([prep, call("21:10", "A")], now, options)[0].startRange,
    undefined,
  );
  assert.equal(
    forecast([prep, post("21:05", "21:40から営業します")], now, options)[0]
      .startRange,
    undefined,
  );
  const afternoon = new Date("2026-12-10T16:30:00+09:00");
  assert.equal(
    forecast([post("16:00", "準備中です")], afternoon, options)[0].startRange,
    undefined,
  );
});
