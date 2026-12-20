import test from "node:test";
import assert from "node:assert/strict";
import {
  parseHistory,
  mergeHistory,
  importRecent,
  loadRows,
} from "../scripts/history.js";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
const p = {
  account: "menya6tousei",
  id: "2133931863735751120",
  text: "今夜の'準備'\n開始",
  createdAt: "2025-12-18T12:23:00.000Z",
};
test("X v2、JSON、JSONL、URLを混在させてもID重複なし", async () => {
  const api = {
    data: [
      { author_id: "123", id: p.id, text: p.text, created_at: p.createdAt },
    ],
    includes: { users: [{ id: "123", username: p.account }] },
  };
  const url = "https://x.com/" + p.account + "/status/" + p.id;
  let count = 0;
  const rows = await mergeHistory(
    [],
    [
      url,
      ...[
        api,
        [p],
        p,
        JSON.stringify(p) + "\n" + JSON.stringify(p),
        url,
      ].flatMap((v) =>
        parseHistory(typeof v === "string" ? v : JSON.stringify(v)),
      ),
    ],
    async () => {
      count++;
      return p;
    },
  );
  assert.deepEqual(rows, [p]);
  assert.equal(count, 1);
});
test("IDの精度喪失、衝突、対象外、未来日時を拒否。解析結果は外部入力から信用しない", async () => {
  for (const patch of [
    { id: 123 },
    { text: "別内容" },
    { account: "unknown" },
    { createdAt: "2100-01-01T12:00:00Z" },
  ])
    await assert.rejects(mergeHistory([p], [{ ...p, ...patch }]));
  assert.deepEqual(
    await mergeHistory([], [{ ...p, hints: { preparing: true } }]),
    [p],
  );
});
test("DBは直近90日を重複排除、古い投稿はローカル評価用のみ", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const f of [
    "0001_init",
    "0002_analysis",
    "0003_poll",
    "0004_observations",
  ])
    sqlite.exec(readFileSync("migrations/" + f + ".sql", "utf8"));
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          const st = sqlite.prepare(sql);
          return {
            run: () => st.run(...args),
            all: () => ({ results: st.all(...args) }),
          };
        },
      };
    },
    batch: (ops) => ops.forEach((op) => op.run()),
  };
  const rows = [p, { ...p, id: "12", createdAt: "2024-01-01T00:00:00.000Z" }];
  const t = Date.parse(p.createdAt);
  assert.deepEqual(await importRecent(db, rows, new Set(), t), {
    total: 2,
    archiveOnly: 1,
    inserted: 1,
    already: 0,
  });
  assert.deepEqual(await loadRows(db), [
    {
      ...p,
      provider: "archive",
      firstSeenAt: null,
      initial: null,
      analyzedAt: null,
    },
  ]);
  assert.equal((await importRecent(db, rows, new Set([p.id]), t)).inserted, 0);
});
