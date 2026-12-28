import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runPostEventEvaluation } from "../apps/worker/src/post-event-evaluation.js";

test("評価は投稿を変更せず、同じジョブを再推論しない", async (t) => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  for (const file of [
    "0001_init",
    "0002_analysis",
    "0008_post_event_evaluation",
  ])
    sql.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      return {
        bind: (...params) => ({
          all: () => ({ results: statement.all(...params) }),
          run: () => statement.run(...params),
        }),
      };
    },
  };
  const now = Date.parse("2026-12-28T09:15:00Z");
  sql
    .prepare(
      "INSERT INTO posts(id,account,createdAt,text) VALUES('shop','menya6tousei',?,'記帳開始')",
    )
    .run(new Date(now - 60000).toISOString());
  const insert = sql.prepare(
    "INSERT INTO post_event_eval(batch,id,expiresAt) VALUES('sample',?,?)",
  );
  insert.run("shop", now + 60000);
  insert.run("expired", now - 60000);
  const ai = {
    run: t.mock.fn(async () => ({
      response: {
        events: [
          { kind: "signup_start", dateRelation: "same", evidence: "記帳開始" },
        ],
      },
    })),
  };
  await Promise.all([
    runPostEventEvaluation(db, ai, now),
    runPostEventEvaluation(db, ai, now),
  ]);
  assert.equal(ai.run.mock.callCount(), 1);
  assert.equal(sql.prepare("SELECT analysis FROM posts").get().analysis, null);
  const job = sql
    .prepare("SELECT state,result FROM post_event_eval WHERE id='shop'")
    .get();
  assert.equal(job.state, "done");
  assert.equal(JSON.parse(job.result).events[0].kind, "signup_start");
  assert.equal(sql.prepare("SELECT used FROM ai_budget").get().used, 1);
});
