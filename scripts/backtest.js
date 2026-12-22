import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  forecast,
  outcomes,
  isPrepCandidate,
} from "../apps/worker/src/forecast.js";
import { tuning } from "../apps/worker/src/tuning.js";

const hours = [12, 18, 21];
const variants = {
  baseline: { usePrep: false, useAI: false },
  prep: { usePrep: true, useAI: false },
  ai: { usePrep: true, useAI: true },
};
const fields = ["open", "start", "signup", "menu"];
const serviceDate = (ms) =>
  new Date(ms + (9 - tuning.rolloverHour) * 3600000).toISOString().slice(0, 10);

function checkLabels(labels) {
  const dates = new Set();
  for (const { date, open, start, signup, menu } of labels) {
    if (
      !/^\d{4}-\d\d-\d\d$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date ||
      dates.has(date) ||
      typeof open !== "boolean" ||
      typeof menu !== "string" ||
      ![start, signup].every(
        (m) => m === null || (Number.isInteger(m) && m >= 0 && m < 2160),
      )
    )
      throw Error("ラベルの形式または日付の重複を確認してください");
    dates.add(date);
  }
}

function predict(d) {
  const open =
    d.score == null
      ? null
      : d.score >= tuning.likelyScore
        ? true
        : d.score < tuning.unlikelyBelow
          ? false
          : null;
  return {
    score: d.score,
    open,
    start: d.start,
    signup: d.signup,
    menu:
      d.menu
        .replace(/^候補：/, "")
        .replace(/（過去\d+回）$/, "")
        .trim() || null,
  };
}

// 判定時点で公式から既知だった項目、既に到来した時刻を全モデル共通で除外。
function exclusions(d, actual, minute) {
  if (
    d.status === "closed" ||
    d.status === "ended" ||
    (actual.open && actual.start != null && actual.start <= minute)
  )
    return Object.fromEntries(fields.map((k) => [k, "済"]));
  if (
    d.status === "open" &&
    d.start != null &&
    !d.estimatedStart &&
    d.start < tuning.eveningHour * 60 &&
    actual.start >= tuning.eveningHour * 60
  )
    return Object.fromEntries(fields.map((k) => [k, "別の営業回"]));
  const skip = {};
  if (d.status === "open" || (actual.signup != null && actual.signup <= minute))
    skip.open = "済";
  if (!actual.open)
    return { ...skip, start: "休業", signup: "休業", menu: "休業" };
  if (d.start != null && !d.estimatedStart) skip.start = "済";
  if (
    d.signupStatus !== "unknown" ||
    (d.signup != null && !d.estimatedSignup) ||
    (actual.signup != null && actual.signup <= minute)
  )
    skip.signup = "済";
  if (d.menu && !d.menu.startsWith("候補：")) skip.menu = "済";
  for (const k of ["start", "signup", "menu"]) {
    if (actual[k] == null || actual[k] === "") skip[k] = "未観測";
  }
  return skip;
}

const dish = (text) => text.normalize("NFKC").replace(/\s/g, "");
function error(key, predicted, expected) {
  if (key === "menu")
    return Number(!expected.split("・").map(dish).includes(dish(predicted)));
  if (key === "open") return Number(predicted !== expected);
  return Math.abs(expected - predicted);
}

function metric(key, values) {
  const n = values.length;
  const mean = n ? values.reduce((sum, v) => sum + v, 0) / n : null;
  return key === "menu" || key === "open"
    ? { n, hitPct: n ? Math.round((1 - mean) * 1000) / 10 : null }
    : { n, maeMinutes: n ? Math.round(mean * 10) / 10 : null };
}

function summarize(rows) {
  const summary = {};
  for (const key of fields) {
    const eligible = rows.filter((r) => !r.skip[key]);
    const common = eligible.filter((r) =>
      Object.keys(variants).every((v) => r.predictions[v][key] != null),
    );
    const stats = { eligible: eligible.length };
    summary[key] = stats;
    for (const name of Object.keys(variants)) {
      const scored = eligible.filter((r) => r.predictions[name][key] != null);
      const score = (rs) =>
        metric(
          key,
          rs.map((r) => error(key, r.predictions[name][key], r.actual[key])),
        );
      stats[name] = {
        ...score(scored),
        abstained: eligible.length - scored.length,
        common: score(common),
      };
    }
  }
  return summary;
}

export function backtest(posts, labels = [], now = new Date()) {
  if (!Array.isArray(posts) || !Array.isArray(labels))
    throw Error("入力は JSON 配列です");
  checkLabels(labels);
  const sorted = posts
    .map((p) => {
      const ms = Date.parse(p.createdAt);
      if (
        !Number.isFinite(ms) ||
        !/(Z|[+-]\d\d:\d\d)$/.test(p.createdAt) ||
        typeof p.text !== "string" ||
        typeof p.id !== "string"
      )
        throw Error("投稿の日時・本文・ID を確認してください");
      return { ...p, ms };
    })
    .filter((p) => p.ms <= +now)
    .sort((a, b) => a.ms - b.ms);
  const byDate = new Map(
    outcomes(sorted, now).map((d) => [d.date, { ...d, source: "auto" }]),
  );
  for (const d of labels) byDate.set(d.date, { ...d, source: "manual" });
  const days = [...byDate.values()]
    .filter((d) => d.date < serviceDate(+now))
    .sort((a, b) => a.date.localeCompare(b.date));
  const split = Math.floor(days.length / 2);
  const firstPrep = new Map();
  for (const p of sorted) {
    const date = serviceDate(p.ms);
    if (
      p.account === "menya6tousei" &&
      p.ms >= Date.parse(date + "T12:00:00+09:00") &&
      !firstPrep.has(date) &&
      (isPrepCandidate(p.text) || p.hints?.preparing === true)
    )
      firstPrep.set(date, p.ms);
  }
  const details = [];
  let from = 0,
    to = 0;
  for (const [i, actual] of days.entries()) {
    const midnight = Date.parse(actual.date + "T00:00:00+09:00");
    const oldest =
      midnight + (tuning.rolloverHour - tuning.historyDays * 24) * 3600000;
    while (from < sorted.length && sorted[from].ms < oldest) from++;
    const snapshots = hours.map((hour) => ({
      hour,
      ms: midnight + hour * 3600000,
    }));
    const prep = firstPrep.get(actual.date);
    if (prep) snapshots.push({ hour: "afterPrep", ms: prep });
    for (const { hour, ms } of snapshots.sort((a, b) => a.ms - b.ms)) {
      const at = new Date(ms);
      while (to < sorted.length && sorted[to].ms <= +at) to++;
      const visible = sorted.slice(from, to);
      const predictions = {};
      let skip;
      for (const [name, flags] of Object.entries(variants)) {
        const [day] = forecast(visible, at, flags);
        if (name === "baseline")
          skip = exclusions(day, actual, (ms - midnight) / 60000);
        predictions[name] = predict(day);
      }
      details.push({
        split: i < split ? "tune" : "holdout",
        hour,
        at,
        actual,
        skip,
        predictions,
      });
    }
  }
  const summary = {};
  for (const part of ["tune", "holdout"]) {
    const rows = details.filter((r) => r.split === part);
    summary[part] = { days: part === "tune" ? split : days.length - split };
    for (const h of [...hours, "afterPrep"])
      summary[part][h] = summarize(rows.filter((r) => r.hour === h));
  }
  const warnings = [
    "未観測日は休業に数えません。取得漏れや自動抽出の誤り、告知と実際のずれに注意してください。",
  ];
  if (split < 10)
    warnings.push("日数が少ないため優劣の判断を保留してください。");
  if (!days.some((d) => !d.open)) warnings.push("休業の実例がありません。");
  if (!sorted.some((p) => p.hints))
    warnings.push("保存済みAI解析なし。AIの効果は検証できません。");
  return { warnings, summary, details };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const args = process.argv.slice(2);
    const [input, labels, extra] = args.filter((a) => a !== "--tune-only");
    if (
      !input ||
      extra ||
      args.some((a) => a.startsWith("--") && a !== "--tune-only")
    )
      throw Error(
        "node scripts/backtest.js private/history.json [private/labels.json]",
      );
    const read = (path) => JSON.parse(readFileSync(path, "utf8"));
    const report = backtest(read(input), labels ? read(labels) : []);
    if (args.includes("--tune-only")) {
      delete report.summary.holdout;
      report.details = report.details.filter((d) => d.split === "tune");
    }
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(
      err instanceof SyntaxError ? "JSON形式を確認してください" : err.message,
    );
    process.exitCode = 1;
  }
}
