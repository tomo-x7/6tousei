// Keep raw history untouched. Only eligible shop text leaves the PC, via Workers AI.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { mergeHistory, save } from "./history.js";
import {
  eligible,
  policy,
  infer,
  contextFor,
} from "../apps/worker/src/analysis.js";

export async function analyzeArchive(rows, ai, count, cache) {
  cache.exec(
    "CREATE TABLE IF NOT EXISTS attempts (day TEXT PRIMARY KEY, used INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS hints (id TEXT PRIMARY KEY, text TEXT, version INTEGER, data TEXT)",
  );
  const reserve = cache.prepare(
    "INSERT INTO attempts VALUES(?,1) ON CONFLICT(day) DO UPDATE SET used=used+1 WHERE used<? RETURNING used",
  );
  const read = cache.prepare(
    "SELECT data FROM hints WHERE id=? AND text=? AND version=?",
  );
  const write = cache.prepare("INSERT OR REPLACE INTO hints VALUES(?,?,?,?)");
  const stats = { calls: 0, cached: 0, failed: 0, pending: 0 };
  let pause = false;
  const output = [];
  const shop = rows
    .filter((row) => row.account === "menya6tousei")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const positions = new Map(shop.map((row, i) => [row, i]));
  for (const row of rows) {
    if (!eligible(row) || row.hints) {
      output.push(row);
      continue;
    }
    const index = positions.get(row);
    const previous = contextFor(
      row,
      shop.slice(index + 1, index + 1 + policy.contextCount),
    );
    const key = [
      row.id,
      JSON.stringify([
        row.createdAt,
        row.text,
        previous.map((p) => [p.id, p.createdAt, p.text]),
      ]),
      policy.version,
    ];
    let hints;
    const prior = read.get(...key);
    if (prior) {
      hints = JSON.parse(prior.data);
      stats.cached++;
    } else if (
      !pause &&
      stats.calls < count &&
      reserve.get(new Date().toISOString().slice(0, 10), policy.dailyLimit)
    ) {
      stats.calls++;
      try {
        hints = await infer(ai, row, previous);
      } catch {
        pause = true;
        stats.failed++;
      }
      if (hints) write.run(...key, JSON.stringify(hints));
    }
    if (!hints) stats.pending++;
    output.push(hints && Object.keys(hints).length ? { ...row, hints } : row);
  }
  return { output, stats };
}

export async function localRun(client, count) {
  const rows = await mergeHistory(
    JSON.parse(readFileSync("private/history.json", "utf8")),
    [],
  );
  mkdirSync("private", { recursive: true, mode: 0o700 });
  const cache = new DatabaseSync("private/ai-cache.sqlite");
  try {
    const { output, stats } = await analyzeArchive(rows, client, count, cache);
    save(output, "private/analyzed.json");
    console.log("private/analyzed.json", stats);
    if (stats.failed)
      throw Error(
        "AI解析に失敗しました。設定と利用枠を確認してください。成功分は保存済みです。",
      );
  } finally {
    cache.close();
  }
}
