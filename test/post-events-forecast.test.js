import assert from "node:assert/strict";
import test from "node:test";
import { forecast } from "../apps/worker/src/forecast.js";

const date = "2026-11-24";
const at = (time) => new Date(`${date}T${time}:00+09:00`);
const current = at("21:00");
const typed = (kind, evidence, extra = {}) => ({
  kind,
  evidence,
  dateRelation: "same",
  serviceDate: date,
  ...extra,
});
const shop = (id, text, events, options = {}) => ({
  id,
  account: "menya6tousei",
  text,
  createdAt: at("20:00").toISOString(),
  analyzedAt: +at("20:05"),
  hints: { events },
  ...options,
});
const enabled = { usePostEvents: true };

test("型付き営業告知を試験オプションに限定し、解析前や取得前は使わない", () => {
  const body = "本日は営業いたします";
  const post = shop("1", body, [typed("opening", body)]);
  const defaultForecast = forecast([post], current);
  assert.equal(defaultForecast[0].status, "unknown");
  assert.deepEqual(
    defaultForecast,
    forecast([post], current, { usePostEvents: false }),
  );
  assert.equal(forecast([post], current, enabled)[0].status, "open");
  assert.equal(
    forecast([post], current, { ...enabled, useAI: false })[0].status,
    "unknown",
  );
  for (const hidden of [
    { ...post, analyzedAt: undefined },
    { ...post, analyzedAt: +at("21:05") },
    { ...post, firstSeenAt: +at("21:05") },
  ]) {
    assert.deepEqual(forecast([hidden], current, enabled), defaultForecast);
  }
});

test("日付が混在する投稿から本日の開店告知だけを採用し、別日の営業は保護する", () => {
  const evidence = "本日の開店予定は22:50";
  const event = typed("opening", evidence, { minute: 1370 });
  const notes = shop("2", `11/25の材料が届きました。\n${evidence}`, [event]);
  const [legacy, legacyFuture] = forecast([notes], current);
  const [today, tomorrow] = forecast([notes], current, enabled);
  assert.equal(legacy.status, "unknown");
  assert.equal(legacyFuture.start, 1370);
  assert.equal(today.start, 1370);
  assert.equal(today.estimatedStart, false);
  assert.equal(tomorrow.status, "unknown");

  const future = shop("3", `11/25は23:10から営業します。\n${evidence}`, [
    event,
  ]);
  assert.deepEqual(
    forecast([future], current, enabled),
    forecast([future], current),
  );

  const conflict = shop("4", "22:10から営業します", [
    typed("opening", "22:10から営業します", { minute: 1370 }),
  ]);
  assert.equal(forecast([conflict], current, enabled)[0].start, 1330);
});

test("訂正は有効な告知を参照するときだけ採用し、従来の終了時刻を保持する", () => {
  const initial = shop("5", "22:00から翌01:30まで営業します", []);
  const body = "お知らせを変更。22:00から22:40に変更";
  const correction = (correctsId) =>
    shop(
      "6",
      body,
      [
        typed("opening_correction", "22:00から22:40に変更", {
          minute: 1360,
          correctsId,
        }),
      ],
      { createdAt: at("20:30").toISOString(), analyzedAt: +at("20:35") },
    );
  const [result] = forecast([initial, correction("5")], current, enabled);
  assert.equal(result.start, 1360);
  assert.equal(result.end, 1530);
  assert.deepEqual(
    forecast([initial, correction("missing")], current, enabled),
    forecast([initial, correction("missing")], current),
  );
});

test("有効な呼出補完は対象の呼出アカウントだけから同じ営業日に使う", () => {
  const body = "A枠、店前集合です";
  const post = shop("7", body, [typed("call", body, { blocks: ["A"] })], {
    account: "oyobidashi6star",
  });
  const callForecast = (item) =>
    forecast([item], current, { ...enabled, useCallOpening: true })[0];
  assert.deepEqual(forecast([post], current)[0].calls, []);
  const result = callForecast(post);
  assert.deepEqual(result.calls, [{ block: "A", minute: 1200 }]);
  assert.equal(result.startSource, "firstCall");
  assert.deepEqual(
    callForecast({ ...post, account: "menya6tousei" }).calls,
    [],
  );
  assert.deepEqual(
    callForecast({
      ...post,
      hints: {
        events: [
          typed("call", body, { serviceDate: "2026-11-25", blocks: ["A"] }),
        ],
      },
    }).calls,
    [],
  );
});

test("型付き記帳時刻を6時区切りの営業日に限定する", () => {
  const body = "受付を0:20に始めます";
  const signup = shop(
    "8",
    body,
    [typed("signup_start", body, { minute: 1460 })],
    {
      createdAt: "2026-11-25T00:02:00+09:00",
      analyzedAt: Date.parse("2026-11-25T00:03:00+09:00"),
    },
  );
  const now = new Date("2026-11-25T00:10:00+09:00");
  const [region, next] = forecast([signup], now, enabled);
  assert.equal(region.date, date);
  assert.equal(region.signup, 1460);
  assert.equal(region.estimatedSignup, false);
  assert.equal(next.signupStatus, "unknown");
});

test("紐付けのない型付き開店候補で直近の開店告知を上書きしない", () => {
  const direct = shop("9", "22:00から営業します", []);
  const body = "営業は22:40です";
  const candidate = shop(
    "10",
    body,
    [typed("opening", body, { minute: 1360 })],
    {
      createdAt: at("20:30").toISOString(),
      analyzedAt: +at("20:35"),
    },
  );
  assert.equal(forecast([candidate], current, enabled)[0].start, 1360);
  assert.equal(forecast([direct, candidate], current, enabled)[0].start, 1320);
});
