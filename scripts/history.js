import { readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { accounts, statusURL, insert } from "../apps/worker/src/store.js";
import {
  fetchStatus,
  normalize,
  normalizePhotoUrl,
} from "../apps/worker/src/sources.js";
import { decoded } from "../apps/worker/src/analysis.js";
import { database, close } from "./db.js";

export function parseHistory(body) {
  const raw = body.trim().replace(/^\uFEFF/, "");
  if (!raw) throw Error("空ファイルです");
  if (raw.startsWith("[")) return JSON.parse(raw);
  if (raw.startsWith("{")) {
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      return raw
        .split(/\r?\n/)
        .filter((x) => x.trim())
        .map((x) => JSON.parse(x));
    }
    if (Array.isArray(value.data)) {
      // X API v2 responses must include author_id, created_at and expansions=author_id.
      const users = new Map(
        (value.includes?.users ?? []).map((u) => [u.id, u.username]),
      );
      return value.data.map((row) => ({
        account: users.get(row.author_id),
        id: row.id,
        text: row.text,
        createdAt: row.created_at,
      }));
    }
    return [value];
  }
  return raw
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
}
export async function mergeHistory(existing, inputs, fetchOne = fetchStatus) {
  const map = new Map();
  function add(row, trusted = false) {
    if (!accounts.includes(row?.account)) throw Error("対象外のアカウント");
    const p = normalize(row.account, row);
    if (trusted && row.hints) p.hints = row.hints;
    if (trusted)
      for (const k of ["firstSeenAt", "provider", "initial", "analyzedAt"])
        if (row[k] != null) p[k] = row[k];
    const old = map.get(p.id);
    if (
      old &&
      (old.account !== p.account ||
        old.text !== p.text ||
        Math.abs(Date.parse(old.createdAt) - Date.parse(p.createdAt)) >= 1000)
    )
      throw Error("同じIDで内容が矛盾しています " + p.id);
    if (
      !old ||
      p.hints ||
      p.firstSeenAt != null ||
      (!old.photoUrl && p.photoUrl)
    )
      map.set(p.id, { ...old, ...p });
  }
  for (const p of existing) add(p, true);
  for (const [i, row] of inputs.entries()) {
    try {
      if (typeof row === "string") {
        const url = statusURL(row);
        if (!url) throw Error("公式投稿URLを指定してください");
        if (map.get(url[1])?.account !== url[0]) add(await fetchOne(...url));
      } else add(row);
    } catch (err) {
      throw Error("入力 " + (i + 1) + " 件目: " + err.message);
    }
  }
  return [...map.values()].sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}
export async function loadRows(db) {
  const rows = [];
  let id = "";
  while (true) {
    const { results } = await db
      .prepare("SELECT * FROM posts WHERE id>? ORDER BY id LIMIT 100")
      .bind(id)
      .all();
    for (const row of results) {
      const post = decoded(row);
      const photoUrl =
        row.account === accounts[0] ? normalizePhotoUrl(row.photoUrl) : null;
      if (photoUrl) post.photoUrl = photoUrl;
      rows.push(post);
    }
    if (results.length < 100) return rows;
    id = results.at(-1).id;
  }
}
export async function importPosts(db, rows, known) {
  const pending = rows.filter((p) => !known.has(p.id));
  for (let i = 0; i < pending.length; i += 40)
    await db.batch(pending.slice(i, i + 40).map((p) => insert(db, p)));
  return {
    total: rows.length,
    already: rows.length - pending.length,
    inserted: pending.length,
  };
}
export function save(rows, path = "private/history.json") {
  mkdirSync("private", { recursive: true, mode: 0o700 });
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(rows, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(tmp, path);
}
async function main(args) {
  const files = args.filter((a) => !a.startsWith("--"));
  const flags = args.filter((a) => a.startsWith("--"));
  if (
    flags.some((a) => !["--remote", "--dry-run", "--archive-only"].includes(a))
  )
    throw Error("不明なオプションです");
  const db = database(flags.includes("--remote"));
  const path = "private/history.json";
  let existing = [];
  try {
    existing = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const archive = flags.includes("--archive-only");
  const fromDb = archive ? [] : await loadRows(db);
  const inputs = files.flatMap((file) =>
    parseHistory(readFileSync(file, "utf8")),
  );
  const rows = await mergeHistory([...existing, ...fromDb], inputs);
  // Do not send unrelated local history to a remote database on export.
  const ids = new Set(
    inputs.map((p) => (typeof p === "string" ? statusURL(p)[1] : p.id)),
  );
  console.log("検証済み", rows.length, "件、D1既存", fromDb.length, "件");
  if (flags.includes("--dry-run")) return;
  save(rows, path);
  if (!archive && files.length)
    console.log(
      await importPosts(
        db,
        rows.filter((p) => ids.has(p.id)),
        new Set(fromDb.map((p) => p.id)),
      ),
    );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    close();
  }
}
