import { normalize } from "../apps/worker/src/sources.js";
import { accounts } from "../apps/worker/src/store.js";
import { database } from "./db.js";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const minute = 60000;
function plain(html) {
  return html
    .replace(/<br\s*\/?>\s*\n?/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(
      /&(amp|lt|gt|quot|apos|#39);/g,
      (_, k) =>
        ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" })[k],
    )
    .trim();
}
// Accept only original posts with consistent author, permalink, ID and timestamp.
export function parseFeed(account, xml) {
  if (!accounts.includes(account)) throw Error("Unknown account");
  const posts = new Map();
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const id = item.match(/<guid[^>]*>(\d{16,20})<\/guid>/)?.[1];
    if (
      !id ||
      !item.includes("<dc:creator>@" + account + "</dc:creator>") ||
      !item.includes(
        "<link>https://teapawt.net/" + account + "/status/" + id + "</link>",
      )
    )
      continue;
    if (/<title>\s*(?:Pinned:|R to @|RT by @|RT @|@)/i.test(item)) continue;
    const html = item.match(/<description><!\[CDATA\[<p>([\s\S]*?)<\/p>/)?.[1];
    const ms = Number(BigInt(id) >> 22n) + 1288834974657;
    const published = Date.parse(
      item.match(/<pubDate>([^<]+)<\/pubDate>/)?.[1],
    );
    if (
      !html ||
      !Number.isFinite(published) ||
      Math.abs(ms - published) >= 1000 ||
      ms > Date.now() + minute
    )
      continue;
    const text = plain(html);
    if (text && !text.startsWith("@"))
      posts.set(
        id,
        normalize(account, { id, text, createdAt: new Date(ms).toISOString() }),
      );
  }
  if (!posts.size) throw Error("No valid original posts");
  return [...posts.values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 20);
}
export async function recover(db, account) {
  const start = Date.now();
  const row = (
    await db
      .prepare(
        `SELECT
 (SELECT success FROM sync WHERE account=?) AS success,
 (SELECT retryAt FROM poll_log WHERE account=? AND provider='rss' AND startedAt>=? ORDER BY startedAt DESC LIMIT 1) AS retryAt`,
      )
      .bind(account, account, start - 7 * 86400000)
      .all()
  ).results[0];
  if (Date.parse(row.success) > start - 10 * minute || row.retryAt > start)
    return;
  let status = null,
    error = null,
    posts = [],
    retryAt = start + 40 * minute;
  try {
    const r = await fetch("https://teapawt.net/" + account + "/rss", {
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    status = r.status;
    const after = r.headers.get("retry-after");
    if (after)
      retryAt = Math.max(
        retryAt,
        (/^\d+$/.test(after)
          ? start + Number(after) * 1000
          : Date.parse(after)) || 0,
      );
    if (!r.ok) {
      error = "http";
      await r.body?.cancel();
    } else posts = parseFeed(account, await r.text());
  } catch {
    error = status === 200 ? "source" : "network";
  }
  const end = Date.now();
  let count = 0;
  if (!error) {
    const initial = +!(
      await db
        .prepare("SELECT 1 FROM posts WHERE account=? LIMIT 1")
        .bind(account)
        .all()
    ).results.length;
    const result = await db
      .prepare(
        `INSERT OR IGNORE INTO posts(id,account,createdAt,text,provider,firstSeenAt,initial)
 SELECT value->>'$.id',?,value->>'$.createdAt',value->>'$.text','rss',?,? FROM json_each(?) RETURNING id`,
      )
      .bind(account, end, initial, JSON.stringify(posts))
      .all();
    // D1 meta.changes also counts the changeset trigger.
    count = result.results.length;
    const stamp = new Date(end).toISOString();
    await db
      .prepare(
        `INSERT INTO sync(account,checked,success,provider) VALUES(?,?,?,'rss')
 ON CONFLICT(account) DO UPDATE SET checked=excluded.checked,success=excluded.success,provider='rss',error=NULL
 WHERE sync.success IS NULL OR sync.success<?`,
      )
      .bind(account, stamp, stamp, new Date(start).toISOString())
      .run();
  }
  await db
    .prepare(
      "INSERT INTO poll_log(startedAt,finishedAt,account,provider,status,error,newCount,retryAt) VALUES(?,?,?,'rss',?,?,?,?)",
    )
    .bind(start, end, account, status, error, count, retryAt)
    .run();
  console.log(account, "RSS", status, error ?? "ok");
  if (error) throw Error("RSS unavailable");
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.env.D1_ID = readFileSync("wrangler.jsonc", "utf8").match(
    /"database_id":\s*"([a-f0-9-]+)"/,
  )[1];
  for (const account of accounts) {
    try {
      await recover(database(true), account);
    } catch (e) {
      console.error(account, e.message);
      process.exitCode = 1;
    }
  }
}
