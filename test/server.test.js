import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { member } from "../apps/worker/src/auth.js";
import worker from "../apps/worker/src/worker.js";
import {
  sync,
  accounts,
  statusURL,
  validReport,
} from "../apps/worker/src/store.js";

test("Worker rejects unauthenticated API requests and unmatched paths", async () => {
  for (const path of ["/unknown", "/api/dashboard", "/api/report"]) {
    const r = await worker.fetch(
      new Request("https://example.org" + path, {
        headers: { "Cf-Access-Jwt-Assertion": "fake" },
      }),
      { LOCAL: "true", ACCESS_TRUSTED_HOST: "example.org" },
    );
    assert.equal(r.status, 403);
  }
  const req = new Request("http://localhost/");
  assert.equal(await member(req, {}), null);
  assert.equal(await member(req, { LOCAL: "true" }), "local");
  assert.equal(
    (
      await worker.fetch(
        new Request("http://localhost/api/report", { method: "POST" }),
        { LOCAL: "true" },
      )
    ).status,
    403,
  );
});
test("Only official X URLs and recent service-day reports", () => {
  assert.deepEqual(statusURL("https://x.com/menya6tousei/status/123?s=20"), [
    accounts[0],
    "123",
  ]);
  for (const url of [
    "https://x.com/other/status/1",
    "https://x.com.evil/menya6tousei/status/1",
  ])
    assert.equal(statusURL(url), null);
  const p = { date: "2026-12-19", minute: 1500, block: "A" };
  const now = Date.parse("2026-12-20T01:05:00+09:00");
  assert.ok(validReport(p, now));
  for (const delta of [
    { minute: 1510 },
    { block: "AA" },
    { date: "2026-12-15" },
  ])
    assert.ok(!validReport({ ...p, ...delta }, now));
});
function memoryDB() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0002_analysis.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0003_poll.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0004_observations.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0005_forecasts.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0006_report_retention.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0007_post_photo.sql", "utf8"));
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            all: () => ({ results: sqlite.prepare(sql).all(...params) }),
            run: () => sqlite.prepare(sql).run(...params),
          };
        },
        all: () => ({ results: sqlite.prepare(sql).all() }),
        run: () => sqlite.prepare(sql).run(),
      };
    },
    batch: (ops) => ops.map((op) => (op.all ? op.all() : op.run())),
  };
  return { sqlite, db };
}
test("当日確率は両方の取得が新しい場合だけ表示し、取得が止まれば再計算する", async () => {
  const { sqlite, db } = memoryDB();
  const recent = new Date().toISOString();
  const stale = new Date(Date.now() - 2 * 3600000).toISOString();
  const setSuccess = sqlite.prepare(
    "INSERT OR REPLACE INTO sync(account,success) VALUES (?,?)",
  );
  for (const account of accounts) setSuccess.run(account, recent);
  const url = "http://localhost/api/dashboard";
  const get = (path) =>
    worker
      .fetch(new Request(path), { LOCAL: "true", DB: db })
      .then((response) => response.json());
  const fresh = await get(url);
  assert.equal(typeof fresh.days[0].openProbability, "number");
  assert.ok(
    fresh.days.slice(1).every((day) => day.openProbability === undefined),
  );
  setSuccess.run(accounts[1], stale);
  const outOfDate = await get(url + "?since=" + fresh.version);
  assert.notEqual(outOfDate.version, fresh.version);
  assert.equal(outOfDate.days[0].openProbability, undefined);
});
test("D1 sync is idempotent, keeping history and last success on failure", async () => {
  const { sqlite, db } = memoryDB();
  for (let i = 0; i < 2; i++)
    await sync(db, {}, async (account) => [
      { id: account, account, text: "例", createdAt: new Date().toISOString() },
    ]);
  await sync(db, {}, async () => {
    throw Error();
  });
  assert.equal(sqlite.prepare("select count(*) n from posts").get().n, 2);
  assert.equal(
    sqlite
      .prepare(
        "select count(*) n from sync where success is not null and error is not null",
      )
      .get().n,
    2,
  );
});

test("取得の再試行はアカウント別。予備経路の利用後も主経路を再試行し、回復時に解除", async () => {
  const { sqlite, db } = memoryDB();
  const start = Date.now();
  const env = { SOURCE_MODE: "fx", FX_FALLBACK: "teapawt" };
  const calls = [];
  let fail = true;
  const poll = (ms) =>
    sync(
      db,
      env,
      async (account, e) => {
        calls.push(account + " " + e.SOURCE_MODE);
        if (account === accounts[0] && e.SOURCE_MODE === "fx" && fail)
          throw Error();
        return [];
      },
      start + ms,
    );
  const state = () =>
    sqlite.prepare("select * from sync where account=?").get(accounts[0]);
  await poll(0);
  assert.equal(state().provider, "teapawt");
  assert.equal(state().retryAt, start + 60000);
  assert.ok(state().success);
  await poll(30000);
  assert.equal(calls.filter((c) => c.startsWith(accounts[1])).length, 2);
  assert.equal(calls.filter((c) => c === accounts[0] + " fx").length, 1);
  await poll(60000);
  assert.equal(state().retryAt, start + 180000);
  assert.equal(calls.filter((c) => c.endsWith("teapawt")).length, 1);
  fail = false;
  await poll(180000);
  assert.equal(state().failures, 0);
  assert.equal(state().provider, "fx");
  assert.equal(state().error, null);
});
test("429のRetry-After中は個別投稿のAPIにもアクセスしない", async () => {
  const { sqlite, db } = memoryDB();
  const now = Date.now();
  let n = 0;
  for (const ms of [0, 60000])
    await sync(
      db,
      { SOURCE_MODE: "fx", FX_FALLBACK: "teapawt" },
      async () => {
        n++;
        throw Object.assign(Error(), { status: 429, retryAt: now + 600000 });
      },
      now + ms,
    );
  assert.equal(n, 2);
  assert.equal(
    sqlite.prepare("select min(retryAt) as next from sync").get().next,
    now + 600000,
  );
});
test("投稿・解析・着丼の変更だけがデータ更新を通知する", () => {
  const { sqlite } = memoryDB();
  const rev = () =>
    sqlite.prepare("select revision from changeset").get().revision;
  assert.equal(rev(), 0);
  sqlite.exec("INSERT INTO sync(account) VALUES('shop')");
  assert.equal(rev(), 0);
  sqlite.exec(
    "INSERT INTO posts(id,account,createdAt,text) VALUES('1','shop','now','text');UPDATE posts SET analysis='{}';INSERT INTO reports VALUES('date','me','A',1110)",
  );
  assert.equal(rev(), 3);
});

test("fxのCronは30秒後に再取得し、1分設定では1回だけ", async (t) => {
  const { db } = memoryDB();
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    return Response.json({
      code: 200,
      results: [{ type: "status", replying_to: { id: "1" } }],
    });
  });
  const timers = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    timers.push(ms);
    fn();
  });
  const env = { SOURCE_MODE: "fx", DB: db, FX_INTERVAL_SECONDS: "30" };
  const event = { scheduledTime: Date.parse("2026-12-20T15:01:00Z") };
  await worker.scheduled(event, env);
  assert.equal(calls.length, 4);
  assert.equal(timers.length, 1);
  assert.ok(timers[0] > 28000 && timers[0] <= 30000);
  await worker.scheduled(event, { ...env, FX_INTERVAL_SECONDS: "60" });
  assert.equal(calls.length, 6);
});

test("主経路の障害と予備取得の成功を分け、重複取得で初回検知を上書きしない", async () => {
  const { sqlite, db } = memoryDB();
  const now = Date.now();
  const p = {
    id: "1",
    account: accounts[0],
    text: "準備中",
    createdAt: new Date(now - 30000).toISOString(),
  };
  const env = { SOURCE_MODE: "fx", FX_FALLBACK: "teapawt" };
  await sync(
    db,
    env,
    async (a, e) => {
      if (a !== p.account) return [];
      if (e.SOURCE_MODE === "fx")
        throw Object.assign(Error("private token"), { status: 500 });
      return [p];
    },
    now,
    now - 20,
  );
  const events = sqlite
    .prepare("SELECT * FROM poll_log WHERE account=? ORDER BY id")
    .all(p.account);
  assert.deepEqual(
    events.map((r) => [r.provider, r.error, r.status, r.newCount]),
    [
      ["fx", "http", 500, 0],
      ["teapawt", null, 200, 1],
    ],
  );
  assert.equal(events[0].scheduledAt, now - 20);
  assert.equal(events[0].retryAt, now + 60000);
  assert.ok(!JSON.stringify(events).includes("private token"));
  await sync(
    db,
    env,
    async (a) => (a === p.account ? [p, { ...p, id: "2" }] : []),
    now + 60001,
  );
  sqlite.exec("UPDATE posts SET analysis='{}' WHERE id='1'");
  const row = sqlite.prepare("SELECT * FROM posts WHERE id='1'").get();
  assert.equal(row.firstSeenAt, events[1].finishedAt);
  assert.equal(row.provider, "teapawt");
  assert.equal(row.initial, 1);
  assert.ok(row.analyzedAt >= now);
  assert.equal(
    sqlite.prepare("SELECT initial FROM posts WHERE id='2'").get().initial,
    0,
  );
});

test("予測の重複記録を避け、変更・時間経過と保存期限を反映する", async () => {
  const { saveForecast, needsForecast } =
    await import("../apps/worker/src/snapshots.js");
  const { clean } = await import("../apps/worker/src/store.js");
  const { sqlite, db } = memoryDB();
  const now = Date.parse("2026-12-19T20:00:00+09:00");
  sqlite.exec("UPDATE changeset SET revision=7");
  const model = "v1-rules";
  const value = {
    version: "7-" + Math.floor(now / 300000) + "-" + model,
    days: [
      {
        date: "2026-12-19",
        status: "open",
        start: 1260,
        calls: [],
        secret: "private",
      },
    ],
    reports: [],
  };
  await saveForecast(db, value, model, now);
  value.days[0].start = 1300;
  await saveForecast(db, value, model, now + 1);
  const rows = sqlite.prepare("SELECT * FROM forecast_log").all();
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].days)[0].start, 1260);
  assert.ok(!rows[0].days.includes("private"));
  assert.deepEqual(JSON.parse(rows[0].blocks)[0], {
    block: "A",
    call: 1260,
    bowl: 1310,
    lateCall: null,
  });
  assert.equal(await needsForecast(db, model, now), false);
  assert.equal(await needsForecast(db, model, now + 3600000), true);
  sqlite.exec("UPDATE changeset SET revision=8");
  assert.equal(await needsForecast(db, model, now), true);
  sqlite.exec("UPDATE forecast_log SET capturedAt=1");
  await clean(db);
  assert.equal(
    sqlite.prepare("SELECT count(*) n FROM forecast_log").get().n,
    0,
  );
});
test("定期削除後も古い投稿と解析結果を保持する", async () => {
  const { sqlite, db } = memoryDB();
  const { clean } = await import("../apps/worker/src/store.js");
  const analysis = JSON.stringify({ preparing: true });
  sqlite
    .prepare(
      "INSERT INTO posts(id,account,createdAt,text,analysis) VALUES('1',?,'2020-01-01T00:00:00Z','準備中',?)",
    )
    .run(accounts[0], analysis);
  sqlite.exec(
    "INSERT INTO poll_log(startedAt,finishedAt,account,provider,newCount,retryAt) VALUES(1,2,'shop','fx',0,0)",
  );
  await clean(db);
  assert.deepEqual(
    sqlite
      .prepare("SELECT text,analysis FROM posts")
      .all()
      .map((r) => [r.text, r.analysis]),
    [["準備中", analysis]],
  );
  assert.equal(sqlite.prepare("SELECT count(*) n FROM poll_log").get().n, 0);
});
test("閲覧がなくてもCronで週間予測を保存する", async () => {
  const { sqlite, db } = memoryDB();
  sqlite.exec("UPDATE changeset SET revision=777");
  await worker.scheduled(
    { scheduledTime: 60000 },
    { DB: db, SOURCE_MODE: "disabled" },
  );
  const row = sqlite.prepare("SELECT * FROM forecast_log").get();
  assert.equal(JSON.parse(row.days).length, 7);
});

test("Access保護ホストでsubだけを読み取り、別経路と無効な利用者IDを拒否", async (t) => {
  const env = { ACCESS_TRUSTED_HOST: "ramen.example.org" };
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw Error("unexpected JWKS");
  });
  const check = (fields = {}, origin = "https://ramen.example.org") => {
    const body = { sub: "person", ...fields };
    const token =
      "eyJhbGciOiJSUzI1NiJ9." +
      Buffer.from(JSON.stringify(body)).toString("base64url") +
      ".ignored";
    return member(
      new Request(origin + "/api/report", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env,
    );
  };
  assert.equal(await check(), "person");
  for (const sub of [undefined, null, 1, "", "  "])
    assert.equal(await check({ sub }), null);
  for (const origin of [
    "http://ramen.example.org",
    "https://ramen.example.org.evil.test",
    "https://preview.workers.dev",
  ])
    assert.equal(await check({}, origin), null);
  assert.equal(
    await member(new Request("https://ramen.example.org"), env),
    null,
  );
  env.ACCESS_TRUSTED_HOST = "";
  assert.equal(await check(), null);
  delete env.ACCESS_TRUSTED_HOST;
  assert.equal(await check(), null);
  assert.equal(fetch.mock.callCount(), 0);
});

test("401の手動復旧では429・長いRetry-After・他の失敗を変更しない", () => {
  const { sqlite } = memoryDB();
  const sql = readFileSync("scripts/retry-fx-401.sql", "utf8");
  const now = Date.now();
  const start = now - 120000;
  for (const [status, delay, reset] of [
    [401, 900000, true],
    [401, 1000000, false],
    [429, 900000, false],
    [500, 900000, false],
  ]) {
    const until = start + delay;
    sqlite
      .prepare(
        "INSERT OR REPLACE INTO sync(account,failures,retryAt) VALUES(?,5,?)",
      )
      .run(accounts[0], until);
    sqlite
      .prepare(
        "INSERT INTO poll_log(account,provider,status,startedAt,finishedAt,retryAt,newCount) VALUES(?,'fx',?,?,?,?,0)",
      )
      .run(accounts[0], status, start, start + 1000, until);
    assert.equal(sqlite.prepare(sql).run().changes, Number(reset));
  }
});

test("着丼から30日で利用者ハッシュだけを消し、日跨ぎ・同一枠の複数報告を保持", async (t) => {
  const { sqlite, db } = memoryDB();
  const { clean } = await import("../apps/worker/src/store.js");
  const report = sqlite.prepare(
    "INSERT OR REPLACE INTO reports VALUES('2026-06-01',?,'A',?)",
  );
  report.run("one", 1498);
  report.run("one", 1500);
  report.run("two", 1500);
  report.run("three", 1501);
  const at = Date.parse("2026-07-02T01:00:00+09:00");
  let now = at - 1000;
  t.mock.method(Date, "now", () => now);
  const rows = () =>
    sqlite
      .prepare("SELECT date,member,block,minute FROM reports ORDER BY minute")
      .all()
      .map((r) => [r.date, r.member, r.block, r.minute]);
  await clean(db);
  assert.equal(rows().filter((r) => r[1] !== null).length, 3);
  now = at;
  await clean(db);
  assert.deepEqual(rows(), [
    ["2026-06-01", null, "A", 1500],
    ["2026-06-01", null, "A", 1500],
    ["2026-06-01", "three", "A", 1501],
  ]);
  now += 365 * 86400000;
  await clean(db);
  await clean(db);
  assert.deepEqual(
    rows(),
    [1500, 1500, 1501].map((m) => ["2026-06-01", null, "A", m]),
  );
});
