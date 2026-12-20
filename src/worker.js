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
async function dashboard(db, useAI, since) {
  const now = Date.now();
  const [
    {
      results: [{ revision }],
    },
    { results: health },
  ] = await db.batch([
    db.prepare("SELECT revision FROM changeset WHERE id=1"),
    db.prepare("SELECT * FROM sync"),
  ]);
  // Refresh time-dependent estimates every five minutes, immediately on data changes.
  const version =
    revision + "-" + Math.floor(now / 300000) + "-" + Number(useAI);
  if (since === version) return { version, health };
  if (cached?.version === version && now - cached.at < 60000)
    return {
      ...cached.value,
      sources: cached.value.sources.map((s) => ({
        ...s,
        ...health.find((h) => h.account === s.account),
      })),
    };
  const [{ results: shop }, { results: calls }, { results: reports }] =
    await db.batch([
      ...accounts.map((a, i) =>
        db
          .prepare(
            "SELECT * FROM posts WHERE account=? ORDER BY createdAt DESC LIMIT ?",
          )
          .bind(a, i ? 90 : 260),
      ),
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
    version,
    days: forecast([...storePosts, ...calls], new Date(now), { useAI }),
    sources,
    reports,
  };
  cached = { at: now, value, version };
  return value;
}
async function handle(req, env) {
  const sub = await member(req, env);
  if (!sub)
    return json({ error: "Cloudflare Access でログインしてください" }, 403);
  const url = new URL(req.url),
    db = env.DB;
  if (req.method === "GET" && url.pathname === "/api/dashboard")
    return json(
      await dashboard(
        db,
        env.AI_ENABLED === "true",
        url.searchParams.get("since"),
      ),
    );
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
  async scheduled(event, env) {
    const start = Date.now();
    const minute = new Date(event.scheduledTime ?? start).getUTCMinutes();
    const fast = env.SOURCE_MODE === "fx";
    if (fast || (env.SOURCE_MODE !== "disabled" && minute % 5 === 0))
      await sync(env.DB, env, fetchPosts);
    if (minute === 0) await clean(env.DB);
    const jobs = [];
    if (env.AI_ENABLED === "true") jobs.push(analyzeNext(env.DB, env.AI));
    if (
      fast &&
      env.FX_INTERVAL_SECONDS === "30" &&
      Date.now() - start < 30000
    ) {
      jobs.push(
        new Promise((resolve) =>
          setTimeout(resolve, 30000 - (Date.now() - start)),
        ).then(() => sync(env.DB, env, fetchPosts)),
      );
    }
    await Promise.all(jobs);
  },
};
