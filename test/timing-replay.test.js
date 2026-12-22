import assert from "node:assert/strict";
import test from "node:test";
import { timingReplay } from "../scripts/timing-replay.js";

const timestamp = (value) => Date.parse(`2026-${value}:00+09:00`);
const post = (value, text, extra = {}) => ({
  account: "menya6tousei",
  id: value,
  createdAt: `2026-${value}:00+09:00`,
  text,
  ...extra,
});

test("前日と当日の投稿を利用可能な時刻から使い、日別実績も取り込みより前に学習へ渡さない", () => {
  const lastSeen = timestamp("12-17T22:00");
  const data = timingReplay([
    post("12-16T17:00", "19時から", { firstSeenAt: lastSeen }),
    post("12-17T21:30", "22時から"),
    post("12-18T18:00", "お休み"),
  ]);
  const before = data.rows.find(
    (row) => row.at === timestamp("12-17T18:00") && row.horizon === 0,
  );
  assert.equal(before.labels.start, 22 * 60);
  assert.equal(before.open, null);
  assert.equal(before.past.length, 0);
  assert.ok(
    !data.rows.some(
      (row) => row.at === timestamp("12-17T23:00") && row.horizon === 0,
    ),
  );
  assert.equal(
    data.outcomes.find((day) => day.start === 19 * 60).observedAt,
    lastSeen,
  );
  assert.ok(!JSON.stringify(data).includes("19時から"));
});
