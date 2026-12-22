import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { eligible } from "../apps/worker/src/analysis.js";
import { isPrepCandidate, outcomes } from "../apps/worker/src/forecast.js";
import { tuning } from "../apps/worker/src/tuning.js";
import { parseHistory } from "./history.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const accounts = ["menya6tousei", "oyobidashi6star"];
const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);
const midnight = (date) => Date.parse(date + "T00:00:00+09:00");
const serviceEnd = (date) => midnight(date) + DAY + tuning.rolloverHour * HOUR;
export const serviceDate = (ms) =>
  isoDate(ms + (9 - tuning.rolloverHour) * HOUR);
const validDate = (date) =>
  typeof date === "string" &&
  /^\d{4}-\d\d-\d\d$/.test(date) &&
  Number.isFinite(Date.parse(date)) &&
  isoDate(Date.parse(date)) === date;

function preparePosts(posts, now) {
  if (!Array.isArray(posts)) throw Error("投稿ファイルは JSON 配列です");
  const byId = new Map();
  let duplicates = 0;
  let future = 0;
  for (const p of posts) {
    if (
      !accounts.includes(p?.account) ||
      typeof p.id !== "string" ||
      !p.id ||
      typeof p.text !== "string" ||
      typeof p.createdAt !== "string" ||
      !/(Z|[+-]\d\d:\d\d)$/.test(p.createdAt)
    )
      throw Error("投稿のアカウント・日時・本文・ID を確認してください");
    const ms = Date.parse(p.createdAt);
    if (!Number.isFinite(ms)) throw Error("投稿の日時を確認してください");
    if (ms > now) {
      future++;
      continue;
    }
    const existing = byId.get(p.id);
    if (existing) {
      if (
        existing.ms !== ms ||
        existing.text !== p.text ||
        existing.account !== p.account
      )
        throw Error("同じ投稿 ID のデータが一致しません");
      duplicates++;
      continue;
    }
    byId.set(p.id, { ...p, ms });
  }
  return {
    posts: [...byId.values()].sort((a, b) => a.ms - b.ms),
    duplicates,
    future,
  };
}

function validateLabels(labels) {
  if (!Array.isArray(labels)) throw Error("実績ファイルは JSON 配列です");
  const seen = new Set();
  for (const label of labels) {
    const { date, open, start, signup, menu, observedAt } = label ?? {};
    if (
      !validDate(date) ||
      seen.has(date) ||
      typeof open !== "boolean" ||
      typeof menu !== "string" ||
      ![start, signup].every(
        (m) => m === null || (Number.isInteger(m) && m >= 0 && m < 2160),
      ) ||
      (observedAt != null && !Number.isSafeInteger(observedAt))
    )
      throw Error(
        "実績の日付・重複・営業の有無・時刻・メニューを確認してください",
      );
    seen.add(date);
  }
}

function emptyDay(date) {
  return {
    date,
    open: false,
    start: null,
    signup: null,
    menu: "",
    calls: [],
    announcementAt: null,
    operationAt: null,
    signupEvidence: null,
    startEvidence: null,
    observedAt: serviceEnd(date),
  };
}

function addNoPostDays(byDate, coverage, byAccount, today) {
  if (!coverage) return;
  const { from, to, excluded = [] } = coverage;
  if (
    !validDate(from) ||
    !validDate(to) ||
    from > to ||
    !Array.isArray(excluded) ||
    !excluded.every((day) => validDate(day) && day >= from && day <= to)
  )
    throw Error("無投稿を休業とする観測期間と除外日を確認してください");
  for (const account of accounts) {
    const dates = [...byAccount.get(account)].sort();
    if (!dates.length || from < dates[0] || to > dates.at(-1))
      throw Error(
        "無投稿を休業とする期間は両アカウントの収録日の範囲内に指定してください",
      );
    const months = new Set(
      dates.filter((d) => d >= from && d <= to).map((d) => d.slice(0, 7)),
    );
    for (
      let month = new Date(from.slice(0, 7) + "-01T00:00:00Z");
      isoDate(+month) <= to;
      month.setUTCMonth(month.getUTCMonth() + 1)
    ) {
      if (!months.has(isoDate(+month).slice(0, 7)))
        throw Error(
          "無投稿を休業とする期間の各月に両アカウントの投稿が必要です",
        );
    }
  }
  const skip = new Set(excluded);
  for (let ms = Date.parse(from); ms <= Date.parse(to); ms += DAY) {
    const date = isoDate(ms);
    if (
      date >= today ||
      skip.has(date) ||
      byDate.has(date) ||
      accounts.some((account) => byAccount.get(account).has(date))
    )
      continue;
    byDate.set(date, {
      ...emptyDay(date),
      source: "no-post",
      openEvidence: "no-post",
    });
  }
}

export function buildForecastData(
  input,
  { labels = [], now = new Date(), noPostCoverage } = {},
) {
  if (!Number.isFinite(+now)) throw Error("集計の基準日時を確認してください");
  validateLabels(labels);
  const today = serviceDate(+now);
  const { posts, duplicates, future } = preparePosts(input, +now);
  const byAccount = new Map(accounts.map((account) => [account, new Set()]));
  for (const post of posts)
    byAccount.get(post.account).add(serviceDate(post.ms));
  const byDate = new Map();
  let closureAfterOperation = 0;
  for (const row of outcomes(posts, new Date(+now), { metadata: true })) {
    const { lastPostAt, ...label } = row;
    if (row.date >= today) continue;
    // A closure after a confirmed service does not erase the earlier service.
    if (!row.open && row.operationAt != null) closureAfterOperation++;
    const open = row.open || row.operationAt != null;
    byDate.set(row.date, {
      ...label,
      open,
      source: "auto",
      openEvidence: !open
        ? "closure"
        : row.operationAt != null
          ? "operation"
          : "announcement",
      startEvidence: row.start === null ? null : "announcement",
      // End-of-day labels can use later corrective posts, never for an earlier origin.
      observedAt: Math.max(serviceEnd(row.date), lastPostAt),
    });
  }
  addNoPostDays(byDate, noPostCoverage, byAccount, today);
  for (const { date, open, start, signup, menu, observedAt } of labels) {
    if (date >= today || observedAt > +now) continue;
    const original = byDate.get(date) ?? emptyDay(date);
    byDate.set(date, {
      ...original,
      date,
      open,
      start,
      signup,
      menu,
      source: "manual",
      openEvidence: "manual",
      startEvidence: start === null ? null : "manual",
      signupEvidence: signup === null ? null : "manual",
      // A manual ground truth file without a timestamp is evaluation-only.
      observedAt:
        observedAt == null ? null : Math.max(serviceEnd(date), observedAt),
    });
  }
  const days = [...byDate.values()].sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  const datesWithPosts = new Set(
    [...byAccount.values()].flatMap((dates) => [...dates]),
  );
  const audit = {
    posts: posts.length,
    duplicatePosts: duplicates,
    futurePosts: future,
    firstDate: posts.length ? serviceDate(posts[0].ms) : null,
    lastDate: posts.length ? serviceDate(posts.at(-1).ms) : null,
    daysWithPosts: datesWithPosts.size,
    daysWithPostsWithoutLabel: [...datesWithPosts].filter(
      (date) => date < today && !byDate.has(date),
    ).length,
    accounts: Object.fromEntries(
      accounts.map((account) => {
        const dates = [...byAccount.get(account)];
        return [
          account,
          {
            posts: posts.filter((p) => p.account === account).length,
            daysWithPosts: dates.length,
            firstDate: dates[0] ?? null,
            lastDate: dates.at(-1) ?? null,
          },
        ];
      }),
    ),
    analysis: {
      eligible: posts.filter(eligible).length,
      hints: posts.filter((p) => p.hints && Object.keys(p.hints).length).length,
      firstSeenAt: posts.filter((p) => p.firstSeenAt != null).length,
      analyzedAt: posts.filter((p) => p.analyzedAt != null).length,
      rulePrep: posts.filter(
        (p) => p.account === "menya6tousei" && isPrepCandidate(p.text),
      ).length,
    },
    evidence: summarizeDays(days),
    closureAfterOperation,
    byYear: {},
  };
  const years = [...new Set(posts.map((p) => serviceDate(p.ms).slice(0, 4)))];
  for (const year of years) {
    audit.byYear[year] = {
      shopPosts: posts.filter(
        (p) => p.account === accounts[0] && serviceDate(p.ms).startsWith(year),
      ).length,
      ...auditCallPosts(
        posts.filter(
          (p) =>
            p.account === accounts[1] && serviceDate(p.ms).startsWith(year),
        ),
      ),
      ...summarizeDays(days.filter((d) => d.date.startsWith(year))),
    };
  }
  return { posts, days, audit };
}

function auditCallPosts(posts) {
  const bodies = posts.map((p) => p.text.normalize("NFKC"));
  return {
    callPosts: posts.length,
    queuePhrasing: bodies.filter((text) =>
      /お越し|どうぞ|お並び|ご集合|集合|お集まり/.test(text),
    ).length,
    numericGroups: bodies.filter((text) =>
      /\d+\s*(?:番|ばん|[〜~ー-]\s*\d+)/.test(text),
    ).length,
  };
}

function summarizeDays(days) {
  const count = (rule) => days.filter(rule).length;
  return {
    days: days.length,
    open: count((d) => d.open),
    operations: count((d) => d.openEvidence === "operation"),
    announcementOnly: count((d) => d.openEvidence === "announcement"),
    closure: count((d) => d.openEvidence === "closure"),
    noPost: count((d) => d.openEvidence === "no-post"),
    manual: count((d) => d.openEvidence === "manual"),
    start: count((d) => d.start != null),
    signup: count((d) => d.signup != null),
    signupPublication: count((d) => d.signupEvidence === "publication"),
    signupAfterStart: count(
      (d) => d.start != null && d.signup != null && d.signup > d.start,
    ),
    menu: count((d) => d.menu),
    callDays: count((d) => d.calls.length),
    calls: days.reduce((total, d) => total + d.calls.length, 0),
  };
}

// Only aggregates leave D1. The statement never selects the post text or report rows.
export async function remoteCoverage(db) {
  const offset = `+${9 - tuning.rolloverHour} hours`;
  const { results: posts } = await db
    .prepare(
      `SELECT account, count(*) AS posts,
      min(date(createdAt, ?)) AS firstDate, max(date(createdAt, ?)) AS lastDate,
      count(firstSeenAt) AS indexed, count(analyzedAt) AS analyzed,
      count(CASE WHEN json_extract(analysis,'$.state')='ok' THEN 1 END) AS analyzedOK
      FROM posts GROUP BY account ORDER BY account`,
    )
    .bind(offset, offset)
    .all();
  const { results: reports } = await db
    .prepare(
      "SELECT count(*) AS reports, count(DISTINCT date) AS days FROM reports",
    )
    .all();
  return { posts, reports: reports[0] };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [arg, extra] = process.argv.slice(2);
    if (!arg || extra)
      throw Error("node scripts/forecast-data.js private/history.json");
    const summary = buildForecastData(
      parseHistory(readFileSync(arg, "utf8")),
    ).audit;
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "JSON 形式を確認してください"
        : error.message,
    );
    process.exitCode = 1;
  }
}
