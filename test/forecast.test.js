import test from "node:test";
import assert from "node:assert/strict";
import { forecast, outcomes } from "../apps/worker/src/forecast.js";

let id = 0;
const at = (stamp) => new Date("2026-" + stamp + "+09:00");
const post = (stamp, text, call = false) => ({
  id: String(++id),
  account: call ? "oyobidashi6star" : "menya6tousei",
  createdAt: at(stamp).toISOString(),
  text,
});

test("日付またぎ、告知前の呼び出し、表記ゆれ、重複、未来の投稿", () => {
  const a = post("12-20T00:07", "Ａの方どうぞ！", true);
  const posts = [
    post("12-19T23:36", "記帳開始しています。"),
    a,
    a,
    post("12-20T00:13", "12/19\n24:15〜28:00\n煮干しらーめん"),
    post("12-20T00:53", "おまたせしました！Bのかたもどうぞ！", true),
    post("12-20T03:12", "iの方もどうぞ！", true),
    post("12-20T03:20", "記帳おしまいです！", true),
    post("12-20T03:50", "記帳解除！", true),
    post("12-20T07:22", "12/20 7:30くらい〜9:30くらい\nふとめんの中華そば"),
    post("12-20T09:24", "おしまい！"),
  ].reverse();
  const [d, next] = forecast(posts, at("12-20T03:30"));
  assert.equal(d.date, "2026-12-19");
  assert.equal(d.start, 1455);
  assert.equal(d.end, 1680);
  assert.equal(d.signup, 1416);
  assert.equal(d.menu, "煮干しらーめん");
  assert.equal(d.signupStatus, "closed");
  assert.equal(d.status, "open");
  assert.deepEqual(d.calls, [
    { block: "A", minute: 1447 },
    { block: "B", minute: 1493 },
    { block: "I", minute: 1632 },
  ]);
  assert.equal(next.start, null);
  assert.equal(forecast(posts, at("12-20T03:51"))[0].signupStatus, "free");
  const [morning] = forecast(posts, at("12-20T09:00"));
  assert.equal(morning.start, 450);
  assert.equal(morning.end, 570);
  assert.deepEqual(morning.calls, []);
  assert.equal(forecast(posts, at("12-20T10:00"))[0].status, "unknown");
});

test("変更と終了を反映し、同じ日の夜営業に朝の記帳を引き継がない", () => {
  const posts = [
    post("12-16T07:10", "きちょうかいしです"),
    post("12-16T07:30", "7:40〜10:00 中華そば"),
    post("12-16T21:08", "Ｆまで記帳済みです"),
    post("12-16T21:18", "21:40〜25:00ラストオーダー"),
    post("12-16T21:41", "22:00からに変更します"),
  ];
  assert.equal(forecast(posts, at("12-16T08:00"))[0].signup, 430);
  assert.equal(forecast(posts, at("12-16T11:00"))[0].status, "ended");
  const [d] = forecast(posts, at("12-16T22:00"));
  assert.equal(d.start, 1320);
  assert.equal(d.end, 1500);
  assert.equal(d.signup, null);
  assert.equal(d.signupStatus, "started");
  assert.equal(d.menu, "");
  assert.deepEqual(d.calls, []);
});

test("年末年始の予定、休業、記帳と開店時刻の区別", () => {
  const result = forecast(
    [
      post("12-31T10:00", "明日はお休みです"),
      post("12-31T10:03", "1/2 18:30から記帳開始 19時半〜1時"),
    ],
    at("12-31T20:00"),
  );
  assert.equal(result.length, 7);
  assert.equal(result[1].date, "2027-01-01");
  assert.equal(result[1].score, 0);
  assert.equal(result[2].date, "2027-01-02");
  assert.equal(result[2].signup, 1110);
  assert.equal(result[2].start, 1170);
  assert.equal(result[2].end, 1500);
});

test("未観測、返信・通販・別アカウントを休業や営業に数えない", () => {
  const posts = [
    post("12-19T18:00", "@friend 今日はお休みです"),
    post("12-19T19:00", "通販営業します"),
    { ...post("12-19T20:00", "営業します"), account: "other" },
  ];
  const days = forecast(posts, at("12-20T06:00"));
  assert.ok(
    days.every(
      (d) => d.score === null && d.status === "unknown" && d.start === null,
    ),
  );
});

test("同曜日の観測が少なければ全体、蓄積後は同曜日から推定", () => {
  const posts = [
    post("12-12T18:00", "20:00〜23:30 醤油らーめん"),
    post("12-09T18:00", "本日休業"),
  ];
  const now = at("12-19T12:00");
  const [few] = forecast(posts, now);
  assert.equal(few.score, 50);
  assert.equal(few.signup, 1160);
  assert.match(few.reason, /全曜日/);
  posts.push(
    post("12-05T19:00", "記帳開始"),
    post("12-05T19:20", "19:30〜23:30 醤油らーめん"),
    post("11-28T20:00", "21:00〜23:30 みそらーめん"),
  );
  const [many] = forecast(posts, now);
  assert.match(many.reason, /同曜日/);
  assert.equal(many.score, 71);
  assert.equal(many.start, 1200);
  assert.equal(many.signup, 1170);
  assert.deepEqual(many.samples, {
    observed: 3,
    starts: 3,
    leads: 1,
    menuMatches: 2,
    menuTotal: 3,
  });
  assert.match(many.reason, /直近56日間.*夜の時刻が分かる3回.*1回の中央値/);
  assert.match(many.menu, /候補.*醤油らーめん/);
});

test("朝の終了後は夜の候補を試算し、実際の告知で更新", () => {
  const posts = [
    post("12-19T19:00", "20:00〜25:00 こってり"),
    post("12-20T07:15", "7:30〜9:30 中華そば"),
    post("12-20T08:12", "記帳解除！", true),
    post("12-20T09:24", "おしまい！"),
    post("12-20T19:00", "記帳開始"),
    post("12-20T19:12", "19:30〜23:00 つけめん"),
  ];
  const [night] = forecast(posts, at("12-20T11:00"));
  assert.match(night.reason, /朝.*終了/);
  assert.equal(night.status, "unknown");
  assert.equal(night.signupStatus, "unknown");
  assert.equal(night.start, 1200);
  assert.equal(night.estimatedStart, true);
  assert.equal(night.estimatedSignup, true);
  assert.match(night.menu, /こってり/);
  const [confirmed] = forecast(posts, at("12-20T20:00"));
  assert.equal(confirmed.start, 1170);
  assert.equal(confirmed.estimatedStart, false);
  assert.equal(confirmed.estimatedSignup, false);
  assert.equal(confirmed.menu, "つけめん");
});

test("履歴なしでも記帳開始後の開店を試算", () => {
  const [d] = forecast([post("12-19T23:35", "記帳開始")], at("12-19T23:36"));
  assert.equal(d.start, 1455);
  assert.equal(d.estimatedStart, true);
});

test("準備からの時間差を過去の同時間帯だけで集計し、深夜も当日扱い", () => {
  const posts = [
    post("12-16T07:00", "じゅんびちゅう"),
    post("12-16T07:25", "記帳開始"),
    post("12-16T07:45", "8:10〜9:30"),
    post("12-17T19:00", "仕込み中"),
    post("12-17T19:10", "記帳開始"),
    post("12-17T19:15", "19:40〜24:30"),
    post("12-18T23:30", "準備します"),
    post("12-18T23:50", "記帳開始"),
    post("12-19T00:10", "12/18 24:30〜28:30"),
    post("12-19T23:50", "仕込んでます"),
    post("12-20T00:20", "記帳開始"),
  ];
  const now = at("12-20T00:00");
  const [d] = forecast(posts, now);
  const [base] = forecast(posts, now, { usePrep: false, useAI: false });
  assert.equal(d.status, "unknown");
  assert.equal(d.start, 1480);
  assert.equal(d.signup, 1445);
  assert.ok(d.score > base.score && d.score < 100);
  assert.notEqual(d.start, base.start);
  assert.match(d.reason, /準備から開店まで50分（2回）/);
  assert.equal(d.estimatedStart, true);
  assert.equal(d.estimatedSignup, true);
  assert.equal(forecast(posts, at("12-20T00:21"))[0].signup, 1460);
});

test("準備の否定、別日向けの仕込み、終了・取消しと古い投稿は根拠にしない", () => {
  for (const text of [
    "準備していない",
    "仕込み終了",
    "明日のために準備中",
    "仕込みだけ",
    "準備中ではありません",
    "準備しますか？",
    "仕込みが終わった",
  ]) {
    const posts = [
      {
        ...post("12-19T18:00", text),
        hints: { preparing: true, start: "23:30" },
      },
    ];
    assert.ok(
      forecast(posts, at("12-19T18:05")).every(
        (d) => d.score === null && d.start === null,
      ),
      text,
    );
  }
  const posts = [post("12-19T18:00", "18時から仕込み")];
  assert.equal(forecast(posts, at("12-19T18:05"))[0].status, "unknown");
  assert.equal(forecast(posts, at("12-19T23:00"))[0].score, null);
  posts.push(post("12-19T18:30", "仕込み中止"));
  assert.equal(forecast(posts, at("12-19T18:35"))[0].start, null);
  posts.push(post("12-19T18:40", "準備していましたが本日休業"));
  assert.equal(forecast(posts, at("12-19T18:45"))[0].score, 0);
});

test("AIヒントを告知や実績と分離し、規則で判明した項目を優先", () => {
  const posts = [
    {
      ...post("12-19T22:00", "火を入れた"),
      hints: { preparing: true, start: "00:30", signup: "23:00", menu: "味噌" },
    },
    post("12-19T22:45", "記帳開始"),
    post("12-19T22:50", "24:10〜28:00 塩らーめん"),
  ];
  const now = at("12-19T22:30");
  const [hint] = forecast(posts, now);
  assert.equal(hint.start, 1470);
  assert.equal(hint.signup, 1380);
  assert.equal(hint.status, "unknown");
  assert.equal(hint.signupStatus, "unknown");
  assert.ok(hint.estimatedStart && hint.estimatedSignup);
  assert.match(hint.menu, /候補.*味噌/);
  assert.match(hint.reason, /AI/);
  assert.equal(forecast(posts, now, { useAI: false })[0].start, null);
  assert.deepEqual(outcomes(posts, now), []);
  const [d] = forecast(posts, at("12-19T23:00"));
  assert.equal(d.start, 1450);
  assert.equal(d.signup, 1365);
  assert.equal(d.menu, "塩らーめん");
  assert.equal(d.estimatedStart, false);
  assert.equal(d.estimatedSignup, false);
});

test("朝の終了後の準備は夜の推定に使い、評価用の実績からは除外", () => {
  const posts = [
    post("01-01T17:00", "本日休業"),
    post("12-18T22:00", "仕込み中"),
    post("12-19T07:30", "7:45〜9:00 つけめん"),
    post("12-19T07:50", "記帳解除", true),
    post("12-19T09:01", "おしまい"),
    post("12-19T20:00", "準備中"),
    post("12-19T20:20", "記帳開始"),
    post("12-19T20:30", "20:45〜25:00 ラーメン"),
    post("12-19T20:35", "明日はお休み"),
  ];
  const now = at("12-19T20:10");
  const [d] = forecast(posts, now);
  assert.equal(d.start, 1250);
  assert.equal(d.signup, 1215);
  assert.equal(d.status, "unknown");
  assert.equal(d.signupStatus, "unknown");
  assert.deepEqual(outcomes(posts, now), [
    { date: "2026-01-01", open: false, signup: null, start: null, menu: "" },
    {
      date: "2026-12-19",
      open: true,
      signup: null,
      start: 465,
      menu: "つけめん",
    },
  ]);
  assert.deepEqual(outcomes(posts, at("12-19T21:00")).at(-1), {
    date: "2026-12-19",
    open: true,
    signup: 1220,
    start: 1245,
    menu: "ラーメン",
  });
});

test("昼の4桁の営業時間を読み、価格帯は無視する", () => {
  const [lunch] = forecast(
    [post("12-15T10:38", "準備中。\n昼1200〜1600くらい")],
    at("12-15T10:40"),
  );
  assert.equal(lunch.start, 720);
  assert.equal(lunch.end, 960);
  assert.equal(lunch.estimatedStart, false);
  const [price] = forecast(
    [post("12-15T10:38", "中華そば 1200〜1600円")],
    at("12-15T10:40"),
  );
  assert.equal(price.start, null);
});

test("準備は AI の明示的な肯定・否定を優先。不明・無効時は規則に戻る", () => {
  const now = at("12-19T18:05");
  const p = post("12-19T18:00", "準備中");
  const f = (hints, useAI = true) =>
    forecast([{ ...p, hints }], now, { useAI })[0];
  assert.equal(f({ preparing: false }).start, null);
  assert.equal(f({ preparing: false }, false).start, f({}).start);
  assert.equal(f(undefined).start, 1130);
  assert.match(f({ preparing: true }).reason, /AI/);
  assert.doesNotMatch(f({ preparing: "false" }).reason, /AI/);
});
test("過去の準備時刻もAIで選択し、後から来た無関係な投稿では取り消さない", () => {
  const posts = [
    { ...post("12-18T19:00", "準備中の写真"), hints: { preparing: false } },
    { ...post("12-18T20:00", "火を入れた"), hints: { preparing: true } },
    post("12-18T20:15", "20:30〜23:00"),
    { ...post("12-19T18:00", "火を入れた"), hints: { preparing: true } },
    { ...post("12-19T18:05", "天気の話"), hints: { preparing: false } },
  ];
  const [d] = forecast(posts, at("12-19T18:10"));
  assert.equal(d.start, 1110);
  assert.match(d.reason, /30分（1回）/);
});

test("店の開店・記帳時刻の前置表記、午前午後とおおよその時刻を読む", () => {
  const posts = [
    post("12-19T18:00", "記帳開始は午後11時半頃。開店予定は午前12時半前後。"),
  ];
  const now = at("12-19T18:30");
  const [day] = forecast(posts, now);
  assert.equal(day.signup, 1410);
  assert.equal(day.start, 1470);
  assert.equal(day.estimatedSignup, false);
  assert.equal(day.estimatedStart, false);
  const [label] = outcomes(posts, now, { metadata: true });
  assert.equal(label.signupApproximate, true);
  assert.equal(label.startApproximate, true);

  const [range] = forecast(
    [post("12-19T19:00", "午後11時半〜翌午前2時まで営業します")],
    at("12-19T19:01"),
  );
  assert.equal(range.start, 1410);
  assert.equal(range.end, 1560);
});

test("同じ営業日の連続した二枠を同時刻に呼出し、別日の予定から呼出を作らない", () => {
  const posts = [
    post("12-19T23:59", "Ａ と Ｂ の方、どうぞ！", true),
    post("12-20T00:17", "Ｃ の方 、 お並びください", true),
    post("12-20T00:19", "明日はＤの方どうぞ", true),
  ];
  const [day, tomorrow] = forecast(posts, at("12-20T00:20"));
  assert.deepEqual(day.calls, [
    { block: "A", minute: 1439 },
    { block: "B", minute: 1439 },
    { block: "C", minute: 1457 },
  ]);
  assert.deepEqual(tomorrow.calls, []);
});

test("今日の休業を、別の文にある翌日の話題から区別する", () => {
  const posts = [
    post("12-19T19:00", "本日はお休みです。\n明日は営業を検討中です。"),
  ];
  const [day] = forecast(posts, at("12-19T19:01"));
  assert.equal(day.status, "closed");
});

test("深夜の記帳開始を末尾の翌日の話題に結び付けない", () => {
  const signup = post(
    "12-28T00:51",
    "中華そば\n\n記帳開始\n\n本日は鯛の出汁\n\n明日は別の出汁",
  );
  const [night, upcoming, later] = forecast([signup], at("12-28T01:01"));
  assert.deepEqual(
    [night.date, night.signup, night.menu],
    ["2026-12-27", 1491, "中華そば"],
  );
  assert.equal(upcoming.status, "unknown");
  assert.equal(later.status, "unknown");
  assert.deepEqual(later.links, []);
  const morning = at("12-28T08:00");
  assert.equal(forecast([signup], morning)[1].status, "unknown");
  assert.deepEqual(
    outcomes([signup], morning).map(({ date, signup }) => [date, signup]),
    [["2026-12-27", 1491]],
  );

  const future = post("12-28T00:51", "中華そば\n明日は19時から営業します");
  const [today, tomorrow] = forecast([future], morning);
  assert.equal(today.status, "unknown");
  assert.deepEqual(
    [tomorrow.date, tomorrow.status, tomorrow.start],
    ["2026-12-29", "open", 1140],
  );
});

test("記帳後の翌日付の夜営業と当夜の訂正を同じ回にまとめる", () => {
  const signup = post("12-22T21:33", "記帳開始です");
  const schedule = post("12-22T22:57", "12/23\n23:15〜6:00\n醤油らーめん");
  const correction = post("12-22T23:22", "訂正。\n\n23:30〜100食くらい");
  const posts = [correction, schedule, signup];
  const before = forecast(posts, at("12-22T23:20"));
  assert.equal(before[1].start, 1395);
  const [today, tomorrow] = forecast(posts, at("12-23T03:00"));
  assert.equal(today.signup, 1293);
  assert.equal(today.start, 1410);
  assert.equal(today.menu, "醤油らーめん");
  assert.equal(today.end, 1800);
  assert.equal(tomorrow.status, "unknown");
  assert.deepEqual(tomorrow.links, []);
  const history = outcomes(posts, at("12-24T12:00"), { metadata: true });
  assert.deepEqual(
    history.map((d) => [d.date, d.start]),
    [["2026-12-22", 1410]],
  );
  const next = post("12-23T10:00", "12/23 11:00〜14:00");
  assert.equal(forecast([...posts, next], at("12-23T10:01"))[0].start, 660);
});

test("明示的な翌日予告や別の時間帯の案内は当夜の訂正に巻き込まない", () => {
  for (const text of [
    "明日 23:15〜6:00",
    "12/23 12:00〜15:00",
    "12/23 23:15〜6:00\n明日の営業です",
  ]) {
    const posts = [
      post("12-22T21:33", "記帳開始です"),
      post("12-22T22:57", text),
      post("12-22T23:22", "訂正。23:30〜"),
    ];
    assert.equal(forecast(posts, at("12-22T23:23"))[1].status, "open");
  }
});

test("夜の訂正は途中の雑談を飛ばし、時刻変更を閉店と取り違えない", () => {
  for (const [body, start] of [
    ["すみません、23時半に変更します", 1410],
    ["23:15から23:30に変更", 1410],
    ["23:15 → 23:45", 1425],
    ["時間修正、0時から", 1440],
    ["日付間違えました。本日です", 1395],
  ]) {
    const posts = [
      post("12-22T21:33", "記帳開始です"),
      post("12-22T22:57", "12/23 23:15〜6:00\n醤油らーめん"),
      post("12-22T23:00", "寒いので暖かくしてどうぞ"),
      post("12-22T23:08", body),
    ];
    const [today, tomorrow] = forecast(posts, at("12-23T01:20"), {
      useAI: false,
    });
    assert.equal(today.start, start, body);
    assert.equal(today.end, 1800, body);
    assert.equal(today.menu, "醤油らーめん");
    assert.equal(tomorrow.status, "unknown", body);
  }
});

test("AIによる訂正の紐付けは対象IDと本文の時刻を照合し、別日の予定や記帳は除外", () => {
  const signup = post("12-22T21:33", "記帳開始です");
  const original = post("12-22T22:57", "12/23 23:15〜6:00");
  const body = "やっぱり23:40でお願いします";
  function run(
    text = body,
    correctsId = original.id,
    start = "23:40",
    useAI = true,
  ) {
    const change = {
      ...post("12-22T23:01", text),
      hints: { correctsId, start },
    };
    return forecast([change, original, signup], at("12-22T23:02"), { useAI });
  }
  assert.equal(run()[0].start, 1420);
  assert.equal(run()[1].status, "unknown");
  assert.equal(run(body, signup.id)[1].status, "open");
  assert.equal(run(body, original.id, "23:50")[1].status, "open");
  assert.equal(run(body, original.id, "23:40", false)[1].status, "open");
  for (const text of [
    "明日は23:40に変更",
    "記帳は23:40に訂正",
    "閉店は23:40に変更",
    "23:40からに変更しますか？",
  ]) {
    assert.equal(run(text)[1].status, "open", text);
  }
});
