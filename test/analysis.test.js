import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  hintsFor,
  contextFor,
  analyzeNext,
  decoded,
  policy,
} from "../apps/worker/src/analysis.js";

test("料理名と時刻は本文から検証し、未知のキーや型を拒否", () => {
  assert.deepEqual(
    hintsFor("つけ麺、２１時半、20:05", {
      menu: "つけ麺",
      start: "21:30",
      signup: "20:05",
    }),
    { menu: "つけ麺", start: "21:30", signup: "20:05" },
  );
  assert.deepEqual(
    hintsFor("21時半", { menu: "幻の麺", start: "21:00", signup: "55:55" }),
    {},
  );
  for (const x of ["bad", { preparing: "yes" }, { closed: true }])
    assert.throws(() => hintsFor("test", x));
});
test("AI解析は重複を避け、失敗時も予測は継続し、上限で停止", async () => {
  const sql = new DatabaseSync(":memory:");
  for (const f of ["0001_init", "0002_analysis", "0007_post_photo"])
    sql.exec(readFileSync("migrations/" + f + ".sql", "utf8"));
  const db = {
    prepare(query) {
      return {
        bind(...args) {
          const s = sql.prepare(query);
          return {
            run: () => s.run(...args),
            all: () => ({ results: s.all(...args) }),
          };
        },
      };
    },
  };
  for (const [i, text] of [
    "煮込んでます",
    "寸胴に火を入れた",
    "中華そば",
    "@other 話",
    "Aの方どうぞ",
  ].entries())
    sql
      .prepare("insert into posts(id,account,createdAt,text) values(?,?,?,?)")
      .run(
        String(i),
        i === 4 ? "oyobidashi6star" : "menya6tousei",
        `2026-12-22T08:00:0${i}.000Z`,
        text,
      );
  let runs = 0;
  const ai = {
    async run() {
      if (++runs > 1) throw Error();
      return {
        response: {
          events: [
            {
              kind: "menu",
              dateRelation: "same",
              evidence: "中華そば",
              menu: "中華そば",
            },
          ],
        },
      };
    },
  };
  assert.equal(await analyzeNext(db, null), "off");
  assert.equal(await analyzeNext(db, ai), "skipped");
  assert.equal(await analyzeNext(db, ai), "ok");
  assert.equal(
    decoded(sql.prepare("select * from posts where id='2'").get()).hints.menu,
    "中華そば",
  );
  assert.equal(await analyzeNext(db, ai), "failed");
  sql.prepare("update ai_budget set used=?").run(policy.dailyLimit);
  assert.equal(await analyzeNext(db, ai), "limit");
  assert.equal(runs, 2);
});

test("手元の履歴だけで解析し、イベントなしも保存し、同じ投稿は再送しない", async () => {
  const { analyzeArchive } = await import("../scripts/local-analysis.js");
  const cache = new DatabaseSync(":memory:");
  const rows = [
    { id: "1", account: "menya6tousei", text: "準備中、は昔の話" },
    { id: "2", account: "oyobidashi6star", text: "Aの方どうぞ" },
    { id: "3", account: "menya6tousei", text: "鍋に火を入れました" },
  ].map((p, i) => ({ ...p, createdAt: `2026-12-22T08:00:0${i}.000Z` }));
  const seen = [];
  const client = {
    async run(model, req) {
      const text = JSON.parse(req.messages[1].content).target.text;
      seen.push(text);
      return {
        response: {
          events: text.startsWith("鍋")
            ? [{ kind: "preparation", dateRelation: "same", evidence: text }]
            : [],
        },
      };
    },
  };
  const first = await analyzeArchive(rows, client, 1, cache);
  assert.deepEqual(first.output[0].hints.events, []);
  assert.equal(first.stats.pending, 1);
  const second = await analyzeArchive(rows, client, 2, cache);
  assert.equal(second.stats.cached, 1);
  assert.equal(second.output[2].hints.preparing, true);
  assert.deepEqual(seen, [rows[0].text, rows[2].text]);
  assert.ok(!rows[0].hints);
  cache.prepare("update attempts set used=?").run(policy.dailyLimit);
  assert.equal(
    (await analyzeArchive([{ ...rows[0], id: "4" }], client, 1, cache)).stats
      .pending,
    1,
  );
  cache.close();
});

test("Cronは古い履歴で新着のAI予約枠を消費しない", async () => {
  const sql = new DatabaseSync(":memory:");
  for (const f of ["0001_init", "0002_analysis", "0007_post_photo"])
    sql.exec(readFileSync("migrations/" + f + ".sql", "utf8"));
  const db = {
    prepare(query) {
      return {
        bind(...args) {
          const s = sql.prepare(query);
          return {
            run: () => s.run(...args),
            all: () => ({ results: s.all(...args) }),
          };
        },
      };
    },
  };
  const run = () =>
    analyzeNext(
      db,
      { run: async () => ({ response: { events: [] } }) },
      { scheduled: true },
    );
  const insert = (days) =>
    sql
      .prepare(
        "INSERT INTO posts(id,account,createdAt,text) VALUES(?,'menya6tousei',?,'準備中')",
      )
      .run(String(days), new Date(Date.now() - days * 86400000).toISOString());
  insert(90);
  assert.equal(await run(), "done");
  insert(2);
  sql
    .prepare("insert into ai_budget values(date('now'),?)")
    .run(policy.dailyLimit - policy.liveReserve);
  assert.equal(await run(), "limit");
  insert(0);
  assert.equal(await run(), "ok");
  assert.equal(await run(), "limit");
  sql.close();
});

test("解析には同営業日の直前の店舗投稿だけを渡し、番号を実在する投稿に対応させる", async () => {
  const sql = new DatabaseSync(":memory:");
  for (const f of ["0001_init", "0002_analysis", "0007_post_photo"])
    sql.exec(readFileSync("migrations/" + f + ".sql", "utf8"));
  const db = {
    prepare(query) {
      return {
        bind(...params) {
          const st = sql.prepare(query);
          return {
            run: () => st.run(...params),
            all: () => ({ results: st.all(...params) }),
          };
        },
      };
    },
  };
  const insert = (id, time, text, account = "menya6tousei") =>
    sql
      .prepare(
        "INSERT INTO posts(id,account,createdAt,text,analysis) VALUES(?,?,?,?,?)",
      )
      .run(
        id,
        account,
        new Date("2026-12-22T" + time + "+09:00").toISOString(),
        text,
        id === "target" ? null : "{}",
      );
  insert("old", "18:00", "古い告知");
  insert("signup", "21:33", "記帳開始です");
  insert("schedule", "22:57", "12/23 23:15〜6:00 醤油らーめん");
  insert("reply", "23:00", "@user 返信");
  insert("call", "23:05", "Aの方どうぞ", "oyobidashi6star");
  insert("target", "23:08", "開店時刻を23:40に訂正します");
  insert("future", "23:12", "後の投稿");
  let input;
  const ai = {
    async run(_, req) {
      input = JSON.parse(req.messages[1].content);
      return {
        response: {
          events: [
            {
              kind: "opening_correction",
              dateRelation: "same",
              evidence: "開店時刻を23:40に訂正します",
              time: "23:40",
              timeEvidence: "23:40",
              corrects: "2",
            },
          ],
        },
      };
    },
  };
  assert.equal(await analyzeNext(db, ai), "ok");
  assert.equal(input.target.createdAt, "2026-12-22T14:08:00.000Z");
  assert.deepEqual(
    input.previous.map((p) => p.text),
    ["記帳開始です", "12/23 23:15〜6:00 醤油らーめん"],
  );
  const { hints } = decoded(
    sql.prepare("SELECT * FROM posts WHERE id='target'").get(),
  );
  assert.equal(hints.start, "23:40");
  assert.equal(hints.correctsId, "schedule");
  assert.deepEqual(
    hintsFor("23:40", { start: "23:40", corrects: "9" }, [{ id: "x" }]),
    { start: "23:40" },
  );
  assert.deepEqual(
    decoded({
      analysis: JSON.stringify({ version: 2, hints: { preparing: true } }),
    }).hints,
    { preparing: true },
  );
  sql.close();
});

test("AIの文脈は朝6時・4時間・3件の上限を守る", () => {
  const row = (time) => ({
    account: "menya6tousei",
    text: "準備中",
    createdAt: "2026-12-22T" + time + "+09:00",
  });
  const before = (now, times) =>
    contextFor(row(now), times.map(row)).map((p) => p.createdAt.slice(11, 16));
  assert.deepEqual(before("06:30", ["06:31", "06:30", "06:00", "05:59"]), [
    "06:00",
  ]);
  assert.deepEqual(before("22:00", ["18:00", "17:59"]), ["18:00"]);
  assert.deepEqual(before("22:00", ["21:00", "20:00", "19:00", "18:00"]), [
    "19:00",
    "20:00",
    "21:00",
  ]);
});
