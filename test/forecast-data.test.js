import assert from "node:assert/strict";
import test from "node:test";
import { buildForecastData } from "../scripts/forecast-data.js";

let id = 0;
const shop = "menya6tousei";
const caller = "oyobidashi6star";
const post = (day, text, account = shop) => ({
  id: String(id++),
  account,
  createdAt: `2026-07-${day}T20:00:00+09:00`,
  text,
});
const now = new Date("2026-07-09T07:00:00+09:00");

test("無投稿の扱いは観測期間の明示時のみ有効で、投稿ありの未観測と取得除外日を分ける", () => {
  const posts = [
    post("01", "20時から営業します"),
    post("01", "Aの方どうぞ", caller),
    post("03", "雑談"),
    post("05", "お休み"),
    post("05", "投稿のテスト", caller),
  ];
  assert.deepEqual(
    buildForecastData(posts, { now }).days.map((d) => d.date),
    ["2026-07-01", "2026-07-05"],
  );
  const { days } = buildForecastData(posts, {
    now,
    noPostCoverage: {
      from: "2026-07-01",
      to: "2026-07-05",
      excluded: ["2026-07-04"],
    },
  });
  assert.deepEqual(
    days.map((d) => [d.date, d.openEvidence]),
    [
      ["2026-07-01", "operation"],
      ["2026-07-02", "no-post"],
      ["2026-07-05", "closure"],
    ],
  );
  assert.equal(days[1].observedAt, Date.parse("2026-07-03T06:00:00+09:00"));
  assert.throws(
    () =>
      buildForecastData(posts, {
        now,
        noPostCoverage: { from: "2026-06-30", to: "2026-07-05" },
      }),
    /両アカウント/,
  );
});

test("日付をさかのぼる訂正および時刻不明の手動実績を学習に早く渡さない", () => {
  const posts = [
    post("02", "20時から営業します"),
    post("05", "7/2は21時から営業します"),
  ];
  const [day] = buildForecastData(posts, { now }).days;
  assert.equal(day.start, 1260);
  assert.equal(day.announcementAt, Date.parse(posts[0].createdAt));
  assert.equal(day.observedAt, Date.parse(posts[1].createdAt));
  const label = {
    date: day.date,
    open: true,
    start: 1265,
    signup: null,
    menu: "",
  };
  const actual = buildForecastData(posts, { now, labels: [label] }).days[0];
  assert.equal(actual.start, 1265);
  assert.equal(actual.observedAt, null);
});
