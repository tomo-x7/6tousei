import test from "node:test";
import assert from "node:assert/strict";
import { forecast } from "../apps/worker/src/forecast.js";
import { timingDistribution } from "../apps/worker/src/prep-distribution.js";
import {
  beforePrepDistribution,
  timingCandidate,
} from "../apps/worker/src/tuning.js";

test("時間帯の重みは合計1になり、小標本や対象外時刻では予報を作らない", () => {
  const context = { day: 10, minute: 1260 };
  const history = [
    [4, { start: 660 }],
    [5, { start: 660 }],
    [6, { start: 1260 }],
    [7, { start: 1320 }],
    [8, { start: 1500 }],
    [9, { start: 1800 }],
    [10, { start: 1260 }],
  ];
  assert.equal(
    timingDistribution(history, context, "signup", beforePrepDistribution),
    null,
  );
  const distribution = timingDistribution(
    history,
    context,
    "start",
    beforePrepDistribution,
  );
  assert.equal(distribution.samples, 5);
  assert.ok(
    Math.abs(distribution.bins.reduce((sum, value) => sum + value, 0) - 1) <
      1e-12,
  );
  assert.ok(distribution.bins[11 - 6] > 0);
  assert.ok(distribution.bins[21 - 6] > distribution.bins[11 - 6]);
  assert.ok(
    distribution.likelyHours.every(
      ({ from, to }) => to > from && from % 60 === 0,
    ),
  );
  assert.ok(
    distribution.from <= distribution.median &&
      distribution.median <= distribution.to,
  );
});

test("準備投稿前の当日だけに分布を添え、告知や取消後に消す", () => {
  const history = [];
  const post = (day, time, text, id) => ({
    account: "menya6tousei",
    id,
    createdAt: new Date(`2026-12-${day}T${time}:00+09:00`).toISOString(),
    text,
  });
  for (let day = 11; day <= 17; day++) {
    history.push(post(day, "19:15", "20時から記帳", "signup" + day));
    history.push(post(day, "19:30", "21時から営業します", "start" + day));
  }
  const options = {
    timingModel: timingCandidate,
    showBeforePrepDistribution: true,
  };
  const at = new Date("2026-12-18T20:00:00+09:00");
  const [today, tomorrow] = forecast(history, at, options);
  assert.ok(today.timingDistributions.start);
  assert.ok(today.timingDistributions.signup);
  assert.equal(tomorrow.timingDistributions, undefined);
  const [original] = forecast(history, at, { timingModel: timingCandidate });
  assert.equal(today.start, original.start);
  assert.equal(today.signup, original.signup);
  const preparing = post(18, "19:30", "準備中", "preparing");
  const cancelled = post(18, "19:50", "準備は中止します", "cancelled");
  const announcement = post(18, "19:50", "21時から営業します", "announcement");
  for (const fresh of [[preparing], [preparing, cancelled], [announcement]]) {
    const [updated] = forecast([...history, ...fresh], at, options);
    assert.equal(updated.timingDistributions, undefined);
  }
});
