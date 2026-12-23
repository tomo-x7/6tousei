// Only counts from public shop accounts may be printed to public Actions logs.
import { database } from "./db.js";
import { remoteCoverage } from "./forecast-data.js";
import { accounts } from "../apps/worker/src/store.js";
import { forecast } from "../apps/worker/src/forecast.js";
import {
  modelName,
  timingCandidate,
  todayOpenModel,
  tuning,
} from "../apps/worker/src/tuning.js";
const db = database(true);
const history = await remoteCoverage(db);
console.table(history.posts);
console.log("着丼報告の収録数", history.reports);
const read = async (sql, ...params) =>
  (
    await db
      .prepare(sql)
      .bind(...params)
      .all()
  ).results;
const now = new Date();
const day = 86400000,
  shift = (9 - tuning.rolloverHour) * 3600000;
console.table(
  await read(
    `SELECT model,count(*) AS recentSnapshots,max(capturedAt) AS latestCapture,
     count(CASE WHEN json_type(days,'$[0].openProbability')='integer' THEN 1 END) AS withTodayProbability,
     count(CASE WHEN json_type(days,'$[0].startRange')='object' THEN 1 END) AS withOpeningRange,
     count(CASE WHEN json_type(days,'$[0].timingWindows')='object' THEN 1 END) AS withPrePrepTiming
     FROM forecast_log WHERE capturedAt>=? AND model IN (?,?) GROUP BY model`,
    +now - day,
    modelName(true),
    modelName(false),
  ),
);
const since = new Date(
  (Math.floor((+now + shift) / day) - tuning.historyDays) * day - shift,
).toISOString();
const start = +now - 7 * day;
const all = [],
  limited = [];
for (const [i, account] of accounts.entries()) {
  const recent = await read(
    "SELECT status,error,round((unixepoch()*1000-startedAt)/1000) AS secondsAgo FROM poll_log WHERE provider='fx' AND account=? AND startedAt>(unixepoch()-3600)*1000 ORDER BY startedAt DESC LIMIT 4",
    account,
  );
  console.table(recent);
  const [rss] = await read(
    `SELECT count(*) attempts, count(CASE WHEN status=200 AND error IS NULL THEN 1 END) ok,
 count(CASE WHEN newCount>0 THEN 1 END) withInserts,
 min(date(startedAt/1000,'unixepoch','+9 hours')) firstRssJST FROM poll_log WHERE provider='rss' AND startedAt>=? AND account=?`,
    start,
    account,
  );
  const [sources] = await read(
    `SELECT count(*) total,sum(provider='archive') archived,
 sum(provider='rss' AND firstSeenAt>=? AND initial=1) rssInitial,
 sum(provider='rss' AND firstSeenAt>=? AND initial=0) rssLater,
 sum(provider='rss' AND firstSeenAt>=? AND initial=0 AND firstSeenAt-(julianday(createdAt)-2440587.5)*86400000 BETWEEN 0 AND 3600000) rssWithinHour,
 count(CASE WHEN json_extract(analysis,'$.state')='ok' THEN 1 END) aiOk,
 count(CASE WHEN json_extract(analysis,'$.state')='failed' THEN 1 END) aiFailed,
 count(CASE WHEN json_extract(analysis,'$.state')='skipped' THEN 1 END) aiSkipped
 FROM posts WHERE account=?`,
    start,
    start,
    start,
    account,
  );
  const rows = [];
  let offset = 0;
  for (;;) {
    const page = await read(
      "SELECT id,account,createdAt,text,provider FROM posts WHERE account=? AND createdAt>=? ORDER BY createdAt DESC,id DESC LIMIT 100 OFFSET ?",
      account,
      since,
      offset,
    );
    rows.push(...page);
    if (page.length < 100) break;
    offset += 100;
  }
  const used = rows.slice(0, i ? 90 : 260);
  console.log(account, {
    ...rss,
    inserted: Number(sources.rssInitial) + Number(sources.rssLater),
    ...sources,
    inWindow: rows.length,
    used: used.length,
    archiveUsed: used.filter((p) => p.provider === "archive").length,
  });
  all.push(...rows);
  limited.push(...used);
}
for (const [scope, posts] of Object.entries({
  dashboard: limited,
  fullWindow: all,
  withoutArchive: all.filter((p) => p.provider !== "archive"),
})) {
  const days = forecast(posts, now, {
    useAI: false,
    openModel: todayOpenModel,
    timingModel: timingCandidate,
    useCallOpening: true,
    showPrepOpeningRange: true,
    showBeforePrepDistribution: true,
  });
  console.table(
    days.map((d, index) => ({
      scope,
      index,
      ...d.samples,
    })),
  );
}
