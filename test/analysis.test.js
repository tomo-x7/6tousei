import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { hintsFor, analyzeNext, decoded, policy } from "../src/analysis.js";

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
