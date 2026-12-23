import { pathToFileURL } from "node:url";
import { database, close } from "./db.js";
import { outcomes } from "../apps/worker/src/forecast.js";
import { tuning } from "../apps/worker/src/tuning.js";

const DAY = 86400000;
const midnight = (date) => Date.parse(date + "T00:00:00+09:00");
const serviceDate = (ms) =>
  new Date(ms + (9 - tuning.rolloverHour) * 3600000).toISOString().slice(0, 10);
const read = async (db, sql, ...args) =>
  (
    await db
      .prepare(sql)
      .bind(...args)
      .all()
  ).results;

// Nearest-rank percentiles. Boundaries are inclusive at the start, exclusive at the end.
const delays = `WITH samples AS (
  SELECT account,provider,'request' AS metric,finishedAt-startedAt AS ms
    FROM poll_log WHERE startedAt>=? AND startedAt<? AND finishedAt>=startedAt
  UNION ALL
  SELECT account,provider,'scheduled',startedAt-scheduledAt
    FROM poll_log WHERE startedAt>=? AND startedAt<? AND scheduledAt IS NOT NULL
  UNION ALL
  SELECT account,provider,'discovery',firstSeenAt-round((julianday(createdAt)-2440587.5)*86400000)
    FROM posts WHERE firstSeenAt>=? AND firstSeenAt<? AND initial=0
  UNION ALL
  SELECT account,provider,'analysis',analyzedAt-firstSeenAt
    FROM posts WHERE analyzedAt>=? AND analyzedAt<? AND initial=0
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY account,provider,metric ORDER BY ms) AS pos,
    count(*) OVER (PARTITION BY account,provider,metric) AS n FROM samples WHERE ms>=0 OR metric='scheduled'
)
SELECT account,provider,metric,n,round(avg(ms),1) AS meanMs,
 min(CASE WHEN pos*100>=50*n THEN ms END) AS p50Ms,
 min(CASE WHEN pos*100>=95*n THEN ms END) AS p95Ms,
 min(CASE WHEN pos*100>=99*n THEN ms END) AS p99Ms
FROM ranked GROUP BY account,provider,metric,n ORDER BY account,provider,metric`;

const attempts = `SELECT account,provider,status,error,count(*) AS attempts,
 sum(newCount) AS posts,sum(CASE WHEN retryAt>finishedAt THEN 1 ELSE 0 END) AS retries,
 max(retryAt) AS latestRetryAt, max(finishedAt) AS lastAt
FROM poll_log WHERE startedAt>=? AND startedAt<?
GROUP BY account,provider,status,error ORDER BY account,provider,status,error`;

// Keyset pagination avoids offset scans and D1 response limits.
async function* pages(db, sql, args, after) {
  while (true) {
    const rows = await read(db, sql, ...args, ...after);
    for (const row of rows) yield row;
    if (rows.length < 30) break;
    const { stamp, id } = rows.at(-1);
    after = [stamp, id];
  }
}

function summary(matches) {
  const n = matches.length;
  const mean = (fn) =>
    n
      ? Math.round((10 * matches.reduce((s, r) => s + fn(r), 0)) / n) / 10
      : null;
  return {
    n,
    maeMinutes: mean((r) => Math.abs(r.delta)),
    biasMinutes: mean((r) => r.delta),
    leadMinutes: mean((r) => r.lead),
  };
}

export async function audit(db, days = 7, now = Date.now()) {
  if (!Number.isInteger(days) || days < 1 || days > 90)
    throw Error("--days は1〜90の整数です");
  const since = now - days * DAY;
  const first = serviceDate(since),
    last = serviceDate(now);
  const requests = await read(db, attempts, since, now);
  const latency = await read(
    db,
    delays,
    since,
    now,
    since,
    now,
    since,
    now,
    since,
    now,
  );
  const posts = [];
  // Include the previous day to resolve advance announcements and overnight changes.
  for await (const p of pages(
    db,
    "SELECT createdAt AS stamp,id,account,text FROM posts WHERE createdAt<? AND (createdAt,id)>(?,?) ORDER BY createdAt,id LIMIT 30",
    [new Date(now).toISOString()],
    [new Date(midnight(first) - DAY).toISOString(), ""],
  ))
    posts.push({ ...p, createdAt: p.stamp });
  const actual = new Map(
    outcomes(posts, new Date(now))
      .filter((d) => d.date >= first && d.date <= last && d.open)
      .map((d) => [d.date, d]),
  );
  const reports = await read(
    db,
    "SELECT date,block,min(minute) AS minute FROM reports WHERE date>=? AND date<=? GROUP BY date,block",
    first,
    last,
  );
  const calls = new Map(),
    repeated = new Set();
  const logs = [];
  for await (const row of pages(
    db,
    "SELECT capturedAt AS stamp,id,model,days,blocks FROM forecast_log WHERE capturedAt<? AND (capturedAt,id)>(?,?) ORDER BY capturedAt,id LIMIT 30",
    [now],
    [since, 0],
  )) {
    const dates = JSON.parse(row.days);
    const today = dates[0];
    for (const { block, minute } of today.calls ?? []) {
      const k = today.date + block;
      if (calls.has(k) && calls.get(k) !== minute) repeated.add(k);
      calls.set(k, minute);
    }
    logs.push({
      stamp: row.stamp,
      model: row.model,
      days: dates,
      blocks: JSON.parse(row.blocks),
    });
  }
  const bowls = new Map(reports.map((r) => [r.date + r.block, r.minute]));
  const latest = new Map();
  const groups = new Map();
  for (const { stamp, model, days: dates, blocks } of logs) {
    function compare(date, ahead, field, forecast, observed, block = "") {
      if (!Number.isInteger(forecast) || !Number.isInteger(observed)) return;
      const event = midnight(date) + observed * 60000;
      if (event <= stamp || event >= now) return;
      const key = JSON.stringify([model, ahead, field]);
      const target = key + date + block;
      latest.set(target, {
        key,
        delta: forecast - observed,
        lead: (event - stamp) / 60000,
      });
      if (!groups.has(key))
        groups.set(key, { model, ahead, field, matches: [] });
    }
    for (const [ahead, d] of dates.entries()) {
      const truth = actual.get(d.date);
      if (!truth || d.status === "ended" || d.status === "closed") continue;
      if (
        !d.estimatedStart &&
        d.start != null &&
        d.start < tuning.eveningHour * 60 &&
        truth.start >= tuning.eveningHour * 60
      )
        continue;
      if (d.estimatedStart) {
        compare(d.date, ahead, "start", d.start, truth.start);
        if (d.startSource === "firstCall")
          compare(d.date, ahead, "startAfterA", d.start, truth.start);
      }
      if (d.estimatedSignup)
        compare(d.date, ahead, "signup", d.signup, truth.signup);
    }
    const date = dates[0].date;
    for (const { block, call, bowl } of blocks) {
      const k = date + block;
      if (repeated.has(k)) continue;
      compare(date, 0, "call", call, calls.get(k), block);
      if (!(bowls.get(k) < calls.get(k)))
        compare(date, 0, "bowl", bowl, bowls.get(k), block);
    }
  }
  for (const r of latest.values()) groups.get(r.key).matches.push(r);
  const accuracy = Array.from(groups.values(), ({ matches, ...group }) => ({
    ...group,
    ...summary(matches),
  }));
  return {
    since: new Date(since).toISOString(),
    until: new Date(now).toISOString(),
    requests,
    latency,
    accuracy,
    coverage: {
      snapshots: logs.length,
      openDays: actual.size,
      calledBlocks: calls.size,
      reportedBlocks: bowls.size,
      ambiguousBlocks: repeated.size,
    },
    warnings: [
      "欠測は集計対象外。開店は告知、記帳・呼出は投稿、着丼は同枠で最初の報告を使用。複数回の営業や告知変更で誤差が生じます。",
      ...(days > 30
        ? ["取得ログは30日保持のため対象期間の一部が欠測します。"]
        : []),
    ],
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const args = process.argv.slice(2);
    const options = args.filter((a) => a !== "--remote");
    if (options.length && (options.length !== 2 || options[0] !== "--days"))
      throw Error("node scripts/audit.js [--remote] [--days 7]");
    console.log(
      JSON.stringify(
        await audit(
          database(args.includes("--remote")),
          Number(options[1] ?? 7),
        ),
        null,
        2,
      ),
    );
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    close();
  }
}
