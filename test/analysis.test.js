import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  hintsFor,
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
  for (const f of ["0001_init", "0002_analysis"])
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
      .prepare("insert into posts values(?,?,?,?,NULL)")
      .run(
        String(i),
        i === 4 ? "oyobidashi6star" : "menya6tousei",
        String(i),
        text,
      );
  let runs = 0;
  const ai = {
    async run() {
      if (++runs > 1) throw Error();
      return { response: '{"menu":"中華そば"}' };
    },
  };
  assert.equal(await analyzeNext(db, null), "off");
  assert.equal(await analyzeNext(db, ai), "skipped");
  assert.equal(await analyzeNext(db, ai), "ok");
  assert.deepEqual(
    decoded(sql.prepare("select * from posts where id='2'").get()).hints,
    { menu: "中華そば" },
  );
  assert.equal(await analyzeNext(db, ai), "failed");
  sql.prepare("update ai_budget set used=?").run(policy.dailyLimit);
  assert.equal(await analyzeNext(db, ai), "limit");
  assert.equal(runs, 2);
});

test("手元の履歴だけで解析し、否定も保存し、同じ投稿は再送しない", async () => {
  const { analyzeArchive } = await import("../scripts/local-analysis.js");
  const cache = new DatabaseSync(":memory:");
  const rows = [
    { id: "1", account: "menya6tousei", text: "準備中、は昔の話" },
    { id: "2", account: "oyobidashi6star", text: "Aの方どうぞ" },
    { id: "3", account: "menya6tousei", text: "鍋に火を入れました" },
  ];
  const seen = [];
  const client = {
    async run(model, req) {
      const text = req.messages[1].content;
      seen.push(text);
      return { response: { preparing: text.startsWith("鍋") } };
    },
  };
  const first = await analyzeArchive(rows, client, 1, cache);
  assert.equal(first.output[0].hints.preparing, false);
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
  for (const f of ["0001_init", "0002_analysis"])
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
      { run: async () => ({ response: { preparing: true } }) },
      { scheduled: true },
    );
  const insert = (days) =>
    sql
      .prepare("INSERT INTO posts VALUES(?,'menya6tousei',?,'準備中',NULL)")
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
