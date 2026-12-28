import { saveForecast, needsForecast } from "./snapshots.js";
import { analyzeNext, decoded } from "./analysis.js";
import { runPostEventEvaluation } from "./post-event-evaluation.js";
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
import {
  maxOpenFeedAgeMinutes,
  modelName,
  timingCandidate,
  todayOpenModel,
} from "./tuning.js";

const json = (value, status = 200) =>
  Response.json(value, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
let cached;
async function dashboard(db, useAI, since, usePostEvents = false) {
  const now = Date.now();
  const model = modelName(useAI, usePostEvents);
  const [
    {
      results: [{ revision }],
    },
    { results: health },
  ] = await db.batch([
    db.prepare("SELECT revision FROM changeset WHERE id=1"),
    db.prepare("SELECT * FROM sync"),
  ]);
  const feedsCurrent = accounts.every((account) => {
    const lastSuccess = Date.parse(
      health.find((row) => row.account === account)?.success,
    );
    return (
      Number.isFinite(lastSuccess) &&
      now - lastSuccess <= maxOpenFeedAgeMinutes * 60000
    );
  });
  // Refresh time-dependent estimates every five minutes, immediately on data changes.
  const version =
    revision +
    "-" +
    Math.floor(now / 300000) +
    "-" +
    Number(feedsCurrent) +
    "-" +
    model;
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
  const sources = accounts.map((account, i) => {
    const latest = (i ? calls : storePosts)[0];
    return {
      account,
      ...health.find((h) => h.account === account),
      latest: latest
        ? { id: latest.id, text: latest.text, createdAt: latest.createdAt }
        : null,
    };
  });
  const value = {
    version,
    days: forecast([...storePosts, ...calls], new Date(now), {
      useAI,
      usePostEvents,
      openModel: feedsCurrent ? todayOpenModel : null,
      timingModel: timingCandidate,
      useCallOpening: true,
      showPrepOpeningRange: true,
      showBeforePrepDistribution: true,
    }),
    sources,
    reports,
  };
  try {
    await saveForecast(db, value, model, now);
    cached = { at: now, value, version };
  } catch (err) {
    // Never take the dashboard down because its audit write failed.
    console.error("forecast_log", err.name);
  }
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
        env.AI_POST_EVENTS === "true",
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
      await insert(db, p, "manual", Date.now()).run();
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
  return json({ error: "対象がありません" }, 404);
}
async function checkpoint(env) {
  const useAI = env.AI_ENABLED === "true";
  const usePostEvents = env.AI_POST_EVENTS === "true";
  try {
    if (
      await needsForecast(env.DB, modelName(useAI, usePostEvents), Date.now())
    )
      await dashboard(env.DB, useAI, null, usePostEvents);
  } catch (err) {
    console.error("forecast checkpoint", err.name);
  }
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
    const scheduledAt = event.scheduledTime ?? start;
    const minute = new Date(scheduledAt).getUTCMinutes();
    const fast = env.SOURCE_MODE === "fx";
    if (fast || (env.SOURCE_MODE !== "disabled" && minute % 5 === 0))
      await sync(env.DB, env, fetchPosts, start, scheduledAt);
    if (minute === 0) await clean(env.DB);
    const jobs = [];
    if (env.AI_ENABLED === "true")
      jobs.push(
        analyzeNext(env.DB, env.AI, { scheduled: true })
          .catch((err) => {
            const message = String(err.message);
            if (message.includes("ai_budget")) return "budget_error";
            return message.includes("D1") ? "db_error" : "worker_error";
          })
          .then(async (state) => {
            if (state === "ok") return checkpoint(env);
            if (state === "done" || state === "limit") return;
            await env.DB.prepare(
              "INSERT INTO poll_log(startedAt,finishedAt,account,provider,status,error,newCount,retryAt,scheduledAt) VALUES(?,?,'menya6tousei','ai',NULL,?,0,0,?)",
            )
              .bind(start, Date.now(), state, scheduledAt)
              .run();
          }),
      );
    if (
      fast &&
      env.FX_INTERVAL_SECONDS === "30" &&
      Date.now() - start < 30000
    ) {
      jobs.push(
        new Promise((resolve) =>
          setTimeout(resolve, 30000 - (Date.now() - start)),
        ).then(() =>
          sync(env.DB, env, fetchPosts, Date.now(), scheduledAt + 30000).then(
            (rows) => (rows.some((r) => r.newCount) ? checkpoint(env) : null),
          ),
        ),
      );
    }
    await checkpoint(env);
    if (env.AI_POST_EVENT_EVAL === "true" && env.AI_ENABLED === "true")
      jobs.push(
        runPostEventEvaluation(env.DB, env.AI, Date.now()).catch(() => {
          console.warn("投稿イベントの評価ジョブを処理できませんでした。");
        }),
      );
    await Promise.all(jobs);
  },
};
