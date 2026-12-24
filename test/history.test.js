import test from "node:test";
import assert from "node:assert/strict";
import {
  parseHistory,
  mergeHistory,
  importPosts,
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
test("90日より前の投稿もD1に保存し、再取り込みで重複させない", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const f of [
    "0001_init",
    "0002_analysis",
    "0003_poll",
    "0004_observations",
    "0007_post_photo",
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
  const photoUrl = "https://pbs.twimg.com/media/sample?format=png&name=small";
  const rows = [
    p,
    { ...p, id: "12", createdAt: "2024-01-01T00:00:00.000Z", photoUrl },
  ];
  assert.deepEqual(await importPosts(db, rows, new Set()), {
    total: 2,
    inserted: 2,
    already: 0,
  });
  const stored = await loadRows(db);
  assert.deepEqual(
    stored,
    [rows[1], p].map((post) => ({
      ...post,
      provider: "archive",
      firstSeenAt: null,
      initial: null,
      analyzedAt: null,
    })),
  );
  assert.deepEqual(
    await mergeHistory([{ ...rows[1], photoUrl: undefined }], [stored[0]]),
    [rows[1]],
  );
  assert.deepEqual(
    await importPosts(db, rows, new Set(stored.map((post) => post.id))),
    {
      total: 2,
      inserted: 0,
      already: 2,
    },
  );
});
