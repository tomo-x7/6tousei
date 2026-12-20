import { analyzeNext, decoded } from "./analysis.js";
import { member } from "./auth.js";
import {
  sync,
  clean,
  accounts,
  insert,
  validReport,
  statusURL,
} from "./store.js";
import { fetchPosts, fetchStatus } from "./sources.js";
import { forecast } from "./forecast.js";

const json = (value, status = 200) =>
  Response.json(value, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
let cached;
async function dashboard(db, useAI) {
  const now = Date.now();
  if (cached && now - cached.at < 60000) return cached.value;
  const [
    { results: shop },
    { results: calls },
    { results: health },
    { results: reports },
  ] = await db.batch([
    ...accounts.map((a, i) =>
      db
        .prepare(
          "SELECT * FROM posts WHERE account=? ORDER BY createdAt DESC LIMIT ?",
        )
        .bind(a, i ? 90 : 260),
    ),
    db.prepare("SELECT * FROM sync"),
    db.prepare(
      "SELECT date,block,minute FROM reports ORDER BY date DESC,minute DESC LIMIT 80",
    ),
  ]);
  const storePosts = shop.map(decoded);
  const sources = accounts.map((account, i) => ({
    account,
    ...health.find((h) => h.account === account),
    latest: (i ? calls : storePosts)[0] || null,
  }));
  const value = {
    days: forecast([...storePosts, ...calls], new Date(now), { useAI }),
    sources,
    reports,
  };
  cached = { at: now, value };
  return value;
}
async function handle(req, env) {
  const sub = await member(req, env);
  if (!sub)
    return json({ error: "Cloudflare Access でログインしてください" }, 403);
  const url = new URL(req.url),
    db = env.DB;
  if (req.method === "GET" && url.pathname === "/api/dashboard")
    return json(await dashboard(db, env.AI_ENABLED === "true"));
  if (req.method === "POST") {
    if (
      req.headers.get("Origin") !== url.origin ||
      req.headers.get("Content-Type") !== "application/json"
    )
      return json({ error: "送信元を確認できません" }, 403);
    if (Number(req.headers.get("Content-Length") ?? Infinity) > 2048)
      return json({ error: "サイズ超過" }, 413);
    const data = await req.json().catch(() => null);
    if (url.pathname === "/api/report" && validReport(data)) {
      const key = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(data.date + ":" + sub),
      );
      await db
        .prepare("INSERT OR REPLACE INTO reports VALUES(?,?,?,?)")
        .bind(
          data.date,
          Array.from(new Uint8Array(key)).join("-"),
          data.block,
          data.minute,
        )
        .run();
    } else if (url.pathname === "/api/status" && statusURL(data?.url)) {
      let p;
      try {
        p = await fetchStatus(...statusURL(data.url));
      } catch {
        return json({ error: "投稿を確認できませんでした" }, 502);
      }
      await insert(db, p).run();
    } else
      return json(
        {
          error:
            "公式投稿のURL、または過去48時間以内の着丼時刻を確認してください",
        },
        400,
      );
    cached = null;
    return json({ ok: true });
  }
  if (!["GET", "HEAD"].includes(req.method) || url.pathname.startsWith("/api/"))
    return json({ error: "対象がありません" }, 404);
  const asset = await env.ASSETS.fetch(req);
  const response = new Response(asset.body, asset);
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set(
    "Content-Security-Policy",
    "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
  );
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}
export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (err) {
      console.error(err.name);
      return json({ error: "読み込みに失敗しました" }, 500);
    }
  },
  async scheduled(_, env) {
    if (env.SOURCE_MODE === "disabled") {
      if (new Date().getUTCMinutes() < 5) await clean(env.DB);
    } else await sync(env.DB, env, fetchPosts);
    if (env.AI_ENABLED === "true") await analyzeNext(env.DB, env.AI);
    cached = null;
  },
};
