import test from "node:test";
import assert from "node:assert/strict";
import { backtest } from "../scripts/backtest.js";

const at = (day) => new Date("2026-04-" + day + "+09:00");
const replay = (posts, labels = []) => backtest(posts, labels, at("06T06:00"));
const post = (stamp, text, hints) => ({
  id: stamp,
  account: "menya6tousei",
  createdAt: at(stamp).toISOString(),
  text,
  hints,
});
const label = (day, changes = {}) => ({
  date: "2026-04-" + day,
  open: true,
  start: 1380,
  signup: 1340,
  menu: "塩らーめん",
  ...changes,
});

test("日付順に分割。判定時点ちょうどの投稿を含め、1秒後の投稿や翌日のヒントは使わない", () => {
  const labels = [label("02"), label("01")];
  const postAtSix = post("02T18:00", "火を入れました", {
    start: "23:00",
    signup: "22:20",
    menu: "塩らーめん",
  });
  const posts = [
    post("02T18:00:01", "準備中です"),
    postAtSix,
    post("03T09:00", "明日はお休みです"),
  ];
  const report = replay(posts, labels);
  assert.equal(report.details[0].actual.date, "2026-04-01");
  const six = report.details.find(
    (d) => d.hour === 18 && d.actual.date === "2026-04-02",
  );
  assert.equal(six.predictions.baseline.start, null);
  assert.equal(six.predictions.prep.start, null);
  assert.equal(six.predictions.ai.start, 1380);
  assert.deepEqual(
    six.predictions,
    replay([postAtSix], labels).details.find(
      (d) => d.hour === 18 && d.split === "holdout",
    ).predictions,
  );
  const stats = replay(posts.slice(0, 2), labels).summary.holdout[18];
  assert.equal(stats.menu.ai.hitPct, 100);
  assert.equal(stats.start.baseline.abstained, 1);
  assert.equal(stats.start.ai.maeMinutes, 0);
  assert.equal(stats.start.ai.common.n, 0);
  assert.equal(stats.signup.ai.maeMinutes, 0);
});

test("準備は不確定。休業、時刻欠測、未告知での棄権を別々に数える", () => {
  const r = replay(
    [post("01T17:30", "準備中です")],
    [
      label("01", { start: null }),
      label("02", { open: false, start: null, signup: null, menu: "" }),
    ],
  );
  const stats = r.summary.tune[18];
  assert.equal(stats.open.baseline.abstained, 1);
  assert.equal(stats.open.prep.hitPct, 100);
  assert.equal(stats.start.eligible, 0);
  assert.equal(stats.signup.prep.n, 1);
  assert.equal(r.summary.holdout[18].open.eligible, 1);
  assert.equal(r.summary.holdout[18].menu.eligible, 0);
});

test("終了した朝の回を評価せず、夜の予定と翌日未明の訂正は同じ営業日にまとめる", () => {
  const r = replay([
    post("01T18:00", "21:00〜24:00 醤油らーめん"),
    post("03T07:00", "7:30〜9:00 中華そば"),
    post("03T22:00", "23:00〜26:00 塩らーめん"),
    post("04T00:01", "4/3 24:15〜27:00 塩らーめん"),
    post("05T07:00", "7:30〜9:00 中華そば"),
    post("06T06:00", "本日休業"),
  ]);
  assert.equal(r.summary.tune.days, 1);
  assert.equal(r.summary.holdout.days, 2);
  const noon = r.details.find(
    (d) => d.actual.date === "2026-04-03" && d.hour === 12,
  );
  assert.equal(noon.actual.start, 1455);
  assert.equal(noon.predictions.baseline.start, 1260);
  assert.equal(r.summary.holdout[12].start.baseline.common.maeMinutes, 195);
  assert.equal(r.summary.holdout[12].open.eligible, 1);
  assert.equal(r.summary.tune[18].menu.eligible, 0);
  assert.equal(r.summary.tune[18].open.eligible, 0);
  assert.equal(r.summary.tune[18].start.eligible, 0);
});

test("手動ラベルは日単位で優先し、予測履歴には入れない。重複日や形式不備は拒否", () => {
  const r = replay(
    [post("01T22:15", "22:30〜26:00 味噌らーめん")],
    [label("01"), label("04")],
  );
  assert.equal(r.details[0].actual.start, 1380);
  assert.equal(r.details.at(-1).predictions.prep.start, 1350);
  assert.throws(() => replay([], [label("01"), label("01")]), /ラベル/);
  assert.throws(() => replay([], [label("31")]), /ラベル/);
  assert.throws(() => replay([{ id: "1", createdAt: "?", text: "" }]), /投稿/);
  assert.equal(replay([]).summary.holdout[21].open.ai.hitPct, null);
});

test("準備直後の比較は最初の候補で固定し、後続の告知や同じ日の2回目を参照しない", () => {
  const r = replay([
    post("01T19:00", "準備します"),
    post("01T19:05", "準備中です"),
    post("01T19:30", "記帳開始"),
    post("01T19:50", "20:00〜23:00 醤油らーめん"),
  ]);
  const moments = r.details.filter((d) => d.hour === "afterPrep");
  assert.equal(moments.length, 1);
  assert.equal(+moments[0].at, +at("01T19:00"));
  assert.equal(moments[0].predictions.baseline.start, null);
  assert.equal(r.summary.holdout.afterPrep.start.prep.n, 1);
  assert.equal(r.summary.holdout[21].start.eligible, 0);
});

test("正規表現が拾えない準備の第一報も全方式で同時に比較する", () => {
  const report = replay(
    [
      post("01T19:00", "寸胴を温めます", { preparing: true }),
      post("01T19:10", "準備中"),
    ],
    [label("01")],
  );
  const row = report.details.find((d) => d.hour === "afterPrep");
  assert.equal(+row.at, +at("01T19:00"));
  assert.equal(row.predictions.prep.start, null);
  assert.equal(row.predictions.ai.start, 1190);
});
