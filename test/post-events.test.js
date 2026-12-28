import assert from "node:assert/strict";
import test from "node:test";
import {
  eventMessages,
  validatedEvents,
} from "../apps/worker/src/post-events.js";

const shop = { account: "menya6tousei", createdAt: "2026-12-31T16:10:00Z" };
const opening = {
  kind: "opening",
  dateRelation: "same",
  time: "01:30",
  timeEvidence: "1時半",
  evidence: "1時半から開店",
};
const validate = (text, events, extra = {}) =>
  validatedEvents({ ...shop, text, ...extra }, { events }).events;

test("行番号から記帳の原文を取り出し、後続の別日の話題を混ぜない", () => {
  const text = "中華そば\n\n記帳開始です\n本日は鯛\n明日は別の出汁";
  const signup = { kind: "signup_start", dateRelation: "same", line: 2 };
  const [event] = validate(text, [signup]);
  assert.deepEqual(
    [event.serviceDate, event.evidence],
    ["2026-12-31", "記帳開始です"],
  );
  assert.deepEqual(validate(text, [{ ...signup, line: 4 }]), []);
});

test("本文の当日深夜と日付を明記した早朝を営業日に換算する", () => {
  const today = validate("１時半から開店", [opening])[0];
  assert.equal(today.serviceDate, "2026-12-31");
  assert.equal(today.minute, 1530);
  const explicit = validate("1/1 1時半から開店", [
    {
      ...opening,
      dateRelation: "explicit",
      date: "2027-01-01",
      dateEvidence: "1/1",
      evidence: "1/1 1時半から開店",
    },
  ])[0];
  assert.equal(explicit.serviceDate, "2026-12-31");
  assert.equal(explicit.minute, 1530);
  assert.equal(
    validate("明日 1時半から開店", [
      { ...opening, dateRelation: "tomorrow", evidence: "明日 1時半から開店" },
    ])[0].serviceDate,
    "2027-01-01",
  );
});

test("原文にない時刻、日付、品名、否定や別種のイベントを捨てる", () => {
  assert.deepEqual(
    validate("1時半から開店", [
      { ...opening, time: "01:00", timeEvidence: "1時" },
    ]),
    [],
  );
  assert.deepEqual(
    validate("1時半から開店", [
      {
        ...opening,
        dateRelation: "explicit",
        date: "2027-01-02",
        dateEvidence: "1/2",
      },
    ]),
    [],
  );
  assert.deepEqual(
    validate("1時半から営業しません", [
      { ...opening, evidence: "1時半から営業しません" },
    ]),
    [],
  );
  assert.deepEqual(
    validate("記帳終了", [
      { kind: "signup_start", dateRelation: "same", evidence: "記帳終了" },
    ]),
    [],
  );
  assert.deepEqual(
    validate("煮干しそば", [
      {
        kind: "menu",
        dateRelation: "same",
        evidence: "煮干しそば",
        menu: "味噌らーめん",
      },
    ]),
    [],
  );
});

test("明後日と午後付きの時刻を原文の根拠で検証する", () => {
  const evidence = "明後日は午後7時から開店";
  const event = {
    ...opening,
    dateRelation: "day_after_tomorrow",
    time: "19:00",
    timeEvidence: "午後7時",
    evidence,
  };
  const [openingEvent] = validate(evidence, [event]);
  assert.deepEqual(
    [openingEvent.serviceDate, openingEvent.minute],
    ["2027-01-03", 1140],
  );
  assert.deepEqual(
    validate(evidence, [{ ...event, time: "07:00", timeEvidence: "7時" }]),
    [],
  );
  assert.deepEqual(
    validate(evidence, [
      { ...event, dateRelation: "same", evidence: "午後7時から開店" },
    ]),
    [],
  );
});

test("営業時間帯の最初を開店時刻と照合し、終了時刻への取り違えを防ぐ", () => {
  const text = "18:30〜21:00 営業します";
  const event = {
    kind: "opening",
    dateRelation: "same",
    line: 1,
    time: "18:30",
    timeEvidence: text,
  };
  assert.equal(validate(text, [event])[0].minute, 1110);
  assert.deepEqual(validate(text, [{ ...event, time: "21:00" }]), []);
  assert.equal(
    validate("営業します", [
      { kind: "opening", dateRelation: "same", line: 1 },
    ])[0].minute,
    undefined,
  );
});

test("訂正は先行する同じ営業日の告知を参照し、呼出は連続したブロックを検証する", () => {
  const p = { ...shop, text: "1時半に変更します" };
  const event = {
    ...opening,
    kind: "opening_correction",
    evidence: p.text,
    corrects: "1",
  };
  const previous = [
    {
      ...shop,
      id: "123",
      createdAt: "2026-12-31T14:00:00Z",
      text: "23時から営業",
    },
  ];
  assert.equal(
    validatedEvents(p, { events: [event] }, previous).events[0].correctsId,
    "123",
  );
  assert.equal(
    validatedEvents(p, { events: [event] }, [
      { ...previous[0], text: "仕込み中" },
    ]).events.length,
    0,
  );
  const call = {
    kind: "call",
    dateRelation: "same",
    evidence: "AとBの方どうぞ",
    blocks: ["A", "B"],
  };
  assert.deepEqual(
    validate(call.evidence, [call], { account: "oyobidashi6star" })[0].blocks,
    ["A", "B"],
  );
  assert.equal(
    validate(call.evidence, [{ ...call, blocks: ["A", "C"] }], {
      account: "oyobidashi6star",
    }).length,
    0,
  );
  assert.equal(validate(call.evidence, [call]).length, 0);
});

test("画像と本文を同じリクエストにし、視覚準備の結果は添付写真がある場合だけ保持する", () => {
  const post = { ...shop, text: "準備してます" };
  const image = "data:image/jpeg;base64,AAAA";
  assert.equal(eventMessages(post)[1].content.includes("準備してます"), true);
  assert.deepEqual(eventMessages(post, [], image)[1].content[1], {
    type: "image_url",
    image_url: { url: image },
  });
  assert.deepEqual(validatedEvents(post, { events: [], photoPrep: true }), {
    events: [],
  });
  assert.deepEqual(
    validatedEvents(post, { events: [], photoPrep: false }, [], {
      hasPhoto: true,
    }),
    { events: [], photoPrep: false },
  );
});
