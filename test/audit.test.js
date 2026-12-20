import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { audit } from "../scripts/audit.js";

const date = "2026-12-19";
const at = (minute) => Date.parse(date + "T00:00:00+09:00") + minute * 60000;
const account = "menya6tousei";
function setup(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  for (const f of readdirSync("migrations")
    .filter((f) => f.endsWith(".sql"))
    .sort())
    sql.exec(readFileSync("migrations/" + f, "utf8"));
  const db = {
    prepare: (query) => ({
      bind: (...params) => ({
        all: () => ({ results: sql.prepare(query).all(...params) }),
      }),
    }),
  };
  const snapshot = (minute, today, blocks = [], future = []) =>
    sql
      .prepare(
        "INSERT INTO forecast_log(capturedAt,model,version,days,blocks) VALUES(?,?,?,?,?)",
      )
      .run(
        at(minute),
        "v1-rules",
        "test" + minute,
        JSON.stringify([{ date, ...today }, ...future]),
        JSON.stringify(blocks),
      );
  return { sql, db, snapshot };
}

test("取得時間・初回発見・解析を区別し、初回同期や手動追加を遅延に含めない", async (t) => {
  const { db, sql } = setup(t);
  const now = at(1300);
  for (let i = 1; i <= 100; i++) {
    sql
      .prepare(
        "INSERT INTO poll_log(startedAt,finishedAt,account,provider,status,error,newCount,retryAt,scheduledAt) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        now - 1000 - i,
        now - 1000,
        account,
        "fx",
        i === 100 ? 429 : 200,
        i === 100 ? "rate limit" : null,
        0,
        i === 100 ? now + 5000 : 0,
        now - 2000 - i,
      );
  }
  for (const [id, initial, lag] of [
    ["a", 1, 10000],
    ["b", 0, 1234],
    ["c", null, 40000],
  ]) {
    sql
      .prepare(
        "INSERT INTO posts(id,account,text,createdAt,provider,initial,firstSeenAt,analyzedAt) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        account,
        "準備中",
        new Date(now - 60000).toISOString(),
        "fx",
        initial,
        now - 60000 + lag,
        now - 59800 + lag,
      );
  }
  const { requests, latency, accuracy } = await audit(db, 1, now);
  assert.equal(requests.find((r) => r.status === 429).retries, 1);
  assert.equal(latency.find((r) => r.metric === "scheduled").p99Ms, 1000);
  const req = latency.find((r) => r.metric === "request");
  assert.deepEqual([req.n, req.p50Ms, req.p95Ms, req.p99Ms], [100, 50, 95, 99]);
  const found = latency.find((r) => r.metric === "discovery");
  assert.equal(found.n, 1);
  assert.equal(found.p50Ms, 1234);
  assert.equal(latency.find((r) => r.metric === "analysis").p50Ms, 200);
  assert.deepEqual(accuracy, []);
});

test("深夜の同一枠の最終事前予測を一度だけ採用。告知済み、事後、欠測を除く", async (t) => {
  const { db, sql, snapshot } = setup(t);
  for (const [minute, text] of [
    [1400, "記帳開始"],
    [1445, "12/19 24:15〜27:00"],
  ])
    sql
      .prepare("INSERT INTO posts(id,account,text,createdAt) VALUES(?,?,?,?)")
      .run(String(minute), account, text, new Date(at(minute)).toISOString());
  for (const minute of [1520, 1525])
    sql
      .prepare("INSERT INTO reports(date,member,block,minute) VALUES(?,?,?,?)")
      .run(date, "user" + minute, "A", minute);
  const forecast = {
    estimatedStart: true,
    estimatedSignup: true,
    start: 1450,
    signup: 1380,
  };
  snapshot(
    60,
    { date: "2026-12-18" },
    [],
    [{ date, ...forecast, start: 1430 }],
  );
  for (let i = 0; i < 31; i++)
    snapshot(1300 + i, { ...forecast, start: 1400 + i });
  snapshot(1399, forecast, [
    { block: "A", call: 1460, bowl: 1500 },
    { block: "Z", call: 1490, bowl: 1550 },
  ]);
  snapshot(1400, {
    start: 1455,
    signup: 1400,
    estimatedStart: false,
    estimatedSignup: true,
  });
  snapshot(
    1455,
    { ...forecast, start: 1455, calls: [{ block: "A", minute: 1455 }] },
    [{ block: "A", call: 1455, bowl: 1515 }],
  );
  snapshot(1520, { calls: [{ block: "A", minute: 1455 }] }, [
    { block: "A", call: 1455, bowl: 1520 },
  ]);
  const report = await audit(db, 2, at(1600));
  assert.equal(report.coverage.snapshots, 36);
  assert.equal(report.accuracy.length, 6);
  const get = (key, ahead = 0) =>
    report.accuracy.find((r) => r.field === key && r.ahead === ahead);
  assert.equal(get("start").maeMinutes, 5);
  assert.equal(get("start", 1).maeMinutes, 25);
  assert.equal(get("signup").biasMinutes, -20);
  assert.equal(get("call").biasMinutes, 5);
  assert.equal(get("bowl").biasMinutes, -5);
  assert.ok(report.accuracy.every((r) => r.n === 1));
  assert.ok(!JSON.stringify(report).includes("user1520"));
});

test("同日に同じ記号の異なる呼出があれば対象外。範囲外の期間指定を拒否", async (t) => {
  const { db, snapshot } = setup(t);
  snapshot(1000, {}, [{ block: "A", call: 1100, bowl: 1150 }]);
  for (const minute of [1100, 1400])
    snapshot(minute, { calls: [{ block: "A", minute }] });
  const report = await audit(db, 1, at(1500));
  assert.equal(report.coverage.ambiguousBlocks, 1);
  assert.deepEqual(report.accuracy, []);
  for (const days of [0, -1, 91, 1.5])
    await assert.rejects(audit(db, days), /days/);
});
