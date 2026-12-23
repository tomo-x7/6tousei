import test from "node:test";
import assert from "node:assert/strict";
import { blockForecast, train } from "@rokutosei/train";

const day = {
  date: "2026-12-19",
  start: 21 * 60,
  end: 26 * 60,
  status: "open",
  calls: [],
};
const settings = { train: "00:15", walk: 10, buffer: 15 };
const now = new Date("2026-12-19T20:00:00+09:00");
const predict = (changes = {}, options = {}, reports = [], at = now) =>
  train({ ...day, ...changes }, { ...settings, ...options }, reports, at);

test("翌日の終電。駅着に余裕を足してちょうど間に合う枠まで", () => {
  const { last, rows } = predict();
  assert.equal(last, "F");
  assert.deepEqual(rows[5], {
    block: "F",
    call: 1365,
    bowl: 1415,
    arrival: 1440,
    lateArrival: null,
    safe: true,
  });
  assert.equal(rows[6].safe, false);
  assert.equal(predict({}, { buffer: 16 }).last, "E");
  assert.equal(predict({}, { walk: 11 }).last, "E");
  assert.equal(predict({}, { train: "23:59" }).last, "E");
  assert.equal(predict({}, { train: "22:29" }).last, null);
  assert.equal(predict({ start: 1455 }).last, null);
});

test("営業日の深夜、終電が過ぎてもさらに翌日の終電に繰り越さない", () => {
  const after = new Date("2026-12-20T00:16:00+09:00");
  assert.equal(predict({}, {}, [], after).rows.length, 0);
  assert.ok(predict({}, { train: "05:59" }, [], after).rows.length > 0);
  assert.equal(predict({}, { train: "06:00" }, [], after).rows.length, 0);
  assert.equal(predict({}, { train: "24:59" }).rows.length, 0);
  assert.equal(predict({}, { walk: -1 }).rows.length, 0);
});

test("遅れた呼出を反映。投稿の抜けはブロック差で補う", () => {
  const calls = [
    { block: "C", minute: 1350 },
    { block: "A", minute: 1260 },
  ];
  const at = new Date("2026-12-19T22:35:00+09:00");
  const { rows } = predict({ start: null, calls }, {}, [], at);
  assert.equal(rows[0].block, "D");
  assert.equal(rows[0].call, 1378);
  assert.equal(calls[0].block, "C");
  const later = new Date("2026-12-19T23:15:00+09:00");
  assert.equal(predict({ calls }, {}, [], later).rows[0].call, 1395);
});

test("同日同枠の着丼報告で長い待ちを反映。短い待ちを過信しない", () => {
  const calls = [{ block: "A", minute: 1260 }];
  const bowl = { block: "A", date: day.date, minute: 1330 };
  const at = new Date("2026-12-19T22:10:00+09:00");
  const calculate = (reports) =>
    predict({ calls }, {}, reports, at).rows[0].arrival;
  assert.equal(calculate([bowl]), 1425);
  assert.equal(calculate([{ ...bowl, date: "2026-12-18" }]), 1405);
  assert.equal(calculate([{ ...bowl, minute: 1290 }]), 1405);
  assert.equal(calculate([{ ...bowl, minute: 1380 }]), 1405);
  assert.equal(calculate([{ ...bowl, block: "J" }]), 1405);
});

test("休業・終了・記帳解除・開店不明・複数周では推測しない。締切後は記帳済み用", () => {
  for (const changes of [
    { status: "closed" },
    { status: "ended" },
    { signupStatus: "free" },
    { start: null },
    { end: day.start },
    {
      calls: [
        { block: "Z", minute: 1200 },
        { block: "A", minute: 1220 },
      ],
    },
  ])
    assert.deepEqual(predict(changes).rows, []);
  assert.match(predict({ signupStatus: "closed" }).note, /記帳済み/);
  assert.equal(predict({ end: null }).rows.at(-1).block, "M");
});

test("同枠の再掲を無視し、終電の判定には呼出の遅い側を使う", () => {
  const calls = [
    { block: "A", minute: 1200 },
    { block: "A", minute: 1205 },
  ];
  const { rows } = predict({ calls }, { train: "22:05" });
  assert.deepEqual(rows[0], {
    block: "B",
    call: 1221,
    bowl: 1271,
    arrival: 1296,
    lateArrival: 1318,
    safe: false,
  });
  assert.equal(predict({ calls }, { train: "22:13" }).last, "B");
});

test("次枠の補正で遅い側の時刻、後続枠、終了時刻の表示制限を変えない", () => {
  const calls = [{ block: "A", minute: 1260 }];
  const current = new Date("2026-12-19T21:35:00+09:00");
  const session = { ...day, calls };
  const baseline = blockForecast(session, [], current, { useNextCall: false });
  const corrected = blockForecast(session, [], current, { useNextCall: true });
  assert.notEqual(corrected[0].call, baseline[0].call);
  assert.equal(corrected[0].lateCall, baseline[0].lateCall);
  assert.ok(corrected[0].call <= corrected[1].call);
  assert.deepEqual(corrected.slice(1), baseline.slice(1));
  const before = train(session, settings, [], current, { useNextCall: false });
  const after = train(session, settings, [], current, { useNextCall: true });
  assert.equal(before.last, after.last);
  assert.deepEqual(
    before.rows.map((row) => row.safe),
    after.rows.map((row) => row.safe),
  );

  const limited = { ...session, end: baseline[0].call };
  assert.deepEqual(
    blockForecast(limited, [], current, { useNextCall: true }),
    [],
  );
  const justBeforeEnd = { ...session, end: baseline[0].call + 1 };
  assert.equal(
    blockForecast(justBeforeEnd, [], current, { useNextCall: true })[0].call,
    baseline[0].call,
  );
});

test("次枠補正の待ち時間帯と分位点がない場合のフォールバック", () => {
  const calls = [{ block: "A", minute: 1260 }];
  const session = { ...day, calls };
  const at = (age) =>
    new Date(Date.parse("2026-12-19T21:00:00+09:00") + age * 60_000);
  const old = (age) =>
    blockForecast(session, [], at(age), { useNextCall: false });
  const next = (age) =>
    blockForecast(session, [], at(age), { useNextCall: true });
  assert.deepEqual(next(19), old(19));
  assert.notEqual(next(25)[0].call, old(25)[0].call);
  assert.equal(next(25)[0].lateCall, old(25)[0].lateCall);
  assert.deepEqual(next(40), old(40));
});
