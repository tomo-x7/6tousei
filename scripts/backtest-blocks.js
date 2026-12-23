import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { callBlocksAt } from "../apps/worker/src/forecast.js";
import {
  blockIndex,
  callPace,
  projectCallTimes,
  callTuning,
} from "../packages/train/call-model.js";
import { trainTuning } from "../packages/train/index.js";

const legacyCallPattern =
  /(?:^|[^a-z])([a-z])(?:の)?(?:方|かた|ブロック)(?:も|は)?(?:どうぞ|お並び|お越し)/i;
const legacyIgnore = /^(?:@|RT |昨日)|催事|出店|通販|宅麺/;
function legacyBlocks(text) {
  const body = text.normalize("NFKC").trim();
  const match = !legacyIgnore.test(body) && body.match(legacyCallPattern);
  return match ? [match[1].toUpperCase()] : [];
}

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
const snapshots = [0, 10, 20, 30];
const initialDays = 10;
const percentile = (sorted, probability) =>
  sorted[Math.ceil(sorted.length * probability) - 1] ?? null;

export function collectSessions(posts, { legacyParser = false } = {}) {
  if (!Array.isArray(posts))
    throw Error("履歴は JSON 配列で指定してください。");
  const days = new Map();
  const seen = new Set();
  let postsWithCall = 0;
  let newest = -Infinity;
  for (const post of posts
    .map((post) => ({ ...post, ms: Date.parse(post.createdAt) }))
    .sort((a, b) => a.ms - b.ms)) {
    if (!Number.isFinite(post.ms) || typeof post.text !== "string")
      throw Error("投稿の日時と本文を確認してください。");
    const serviceDay = Math.floor(
      (post.ms + (9 - trainTuning.rolloverHour) * 60 * minuteMs) / dayMs,
    );
    newest = Math.max(newest, serviceDay);
    if (post.account !== "oyobidashi6star" || seen.has(post.id)) continue;
    seen.add(post.id);
    const blocks = legacyParser
      ? legacyBlocks(post.text)
      : callBlocksAt(post.text, post.ms);
    if (!blocks.length) continue;
    const minute =
      Math.floor((post.ms + 9 * 60 * minuteMs) / minuteMs) -
      serviceDay * 24 * 60;
    const firstSeen = Number.isFinite(post.firstSeenAt)
      ? post.firstSeenAt
      : Date.parse(post.firstSeenAt);
    const observedLive = post.initial === 0 || post.initial === false;
    const seenAt =
      observedLive && Number.isFinite(firstSeen)
        ? Math.max(post.ms, firstSeen)
        : post.ms;
    const visibleMinute =
      Math.floor((seenAt + 9 * 60 * minuteMs) / minuteMs) -
      serviceDay * 24 * 60;
    if (!days.has(serviceDay)) days.set(serviceDay, []);
    for (const block of blocks)
      days.get(serviceDay).push({ block, minute, visibleMinute });
    postsWithCall++;
  }
  // Include complete dates with a single forward sequence of letters.
  const sessions = [];
  let ambiguousDays = 0;
  for (const [day, calls] of days) {
    if (day >= newest) continue;
    if (calls.some((call, i) => i > 0 && call.block < calls[i - 1].block)) {
      ambiguousDays++;
      continue;
    }
    const unique = calls.filter(
      (call, i) => i === 0 || call.block !== calls[i - 1].block,
    );
    if (unique.length > 1) sessions.push({ day, calls: unique });
  }
  return {
    sessions,
    counts: { postsWithCall, observedDays: days.size, ambiguousDays },
  };
}

export function fitQuantiles(sessions) {
  const {
    maxElapsed,
    maxHorizon,
    elapsedBucketMinutes,
    minSamples,
    upperPercentile,
  } = callTuning;
  const samples = Array.from(
    { length: maxElapsed / elapsedBucketMinutes + 1 },
    () => Array.from({ length: maxHorizon }, () => []),
  );
  for (const { calls } of sessions) {
    for (let i = 0; i < calls.length - 1; i++) {
      const anchor = calls[i];
      const gap = calls[i + 1].visibleMinute - anchor.minute;
      for (let h = 1; h <= maxHorizon && i + h < calls.length; h++) {
        const next = calls[i + h];
        if (blockIndex(next.block) - blockIndex(anchor.block) !== h) break;
        for (
          let b = 0;
          b < samples.length && b * elapsedBucketMinutes < gap;
          b++
        ) {
          samples[b][h - 1].push(next.minute - anchor.minute);
        }
      }
    }
  }
  return samples.map((bucket) =>
    bucket.map((values) => {
      if (values.length < minSamples) return null;
      values.sort((a, b) => a - b);
      return [percentile(values, 0.5), percentile(values, upperPercentile)];
    }),
  );
}

export function legacyCall(first, latest, horizon, current) {
  const intervals = blockIndex(latest.block) - blockIndex(first.block);
  const oldPace = 21;
  const oldPrior = 3;
  const pace = Math.max(
    oldPace,
    Math.ceil(
      (oldPrior * oldPace + latest.minute - first.minute) /
        (oldPrior + intervals),
    ),
  );
  return Math.max(current, latest.minute + pace) + (horizon - 1) * pace;
}

function measure(session, quantiles, results) {
  const { calls } = session;
  for (let i = 0; i < calls.length - 1; i++) {
    const latest = calls[i];
    const next = calls[i + 1];
    const first = calls[0];
    const pace = callPace(first, latest);
    for (const age of snapshots) {
      const current = latest.visibleMinute + age;
      if (current >= next.visibleMinute) continue;
      const visible = calls.filter((call) => call.visibleMinute <= current);
      // Replay according to visibility when acquisition times are known.
      if (visible.at(-1) !== latest || visible[0] !== first) continue;
      const projections = projectCallTimes(
        latest,
        current,
        pace,
        callTuning.maxHorizon,
        quantiles,
      );
      const deadline =
        24 * 60 + 15 - trainTuning.callToBowl - trainTuning.meal - 10 - 15;
      for (let j = i + 1; j < calls.length; j++) {
        const actual = calls[j];
        const horizon = blockIndex(actual.block) - blockIndex(latest.block);
        if (horizon > callTuning.maxHorizon) break;
        if (actual.minute <= current) continue;
        const { call, lateCall } = projections[horizon - 1];
        const legacy = legacyCall(first, latest, horizon, current);
        const safeCallBy = Math.max(
          ...projections
            .slice(0, horizon)
            .map((projection) => projection.lateCall ?? projection.call),
        );
        results.push({
          horizon,
          age,
          legacy: actual.minute - legacy,
          candidate: actual.minute - call,
          upperError: lateCall == null ? null : actual.minute - lateCall,
          scenario: {
            observed: actual.minute <= deadline,
            legacy: legacy <= deadline,
            candidate: safeCallBy <= deadline,
          },
        });
      }
    }
  }
}

function summarize(rows) {
  const round = (value) =>
    value == null ? null : Math.round(value * 100) / 100;
  const timings = (key) => {
    const values = rows.map((row) => Math.abs(row[key])).sort((a, b) => a - b);
    return {
      mae: round(
        values.length
          ? values.reduce((a, b) => a + b, 0) / values.length
          : null,
      ),
      p90: percentile(values, 0.9),
    };
  };
  const paired = rows.filter((row) => row.upperError != null);
  const coverage = (key, margin) =>
    round(
      paired.length
        ? paired.filter((row) => row[key] <= margin).length / paired.length
        : null,
    );
  const scenario = (key) => ({
    declaredSafe: rows.filter((row) => row.scenario[key]).length,
    unsafeAmongDeclaredSafe: rows.filter(
      (row) => row.scenario[key] && !row.scenario.observed,
    ).length,
    missedAmongActuallySafe: rows.filter(
      (row) => !row.scenario[key] && row.scenario.observed,
    ).length,
  });
  return {
    n: rows.length,
    scenario: {
      actuallySafe: rows.filter((row) => row.scenario.observed).length,
      legacy: scenario("legacy"),
      candidate: scenario("candidate"),
    },
    legacy: timings("legacy"),
    candidate: timings("candidate"),
    lateCall: {
      n: paired.length,
      candidateCoverage: coverage("upperError", 0),
      legacyCoverageWith15Minutes: coverage("legacy", 15),
    },
  };
}

function describe(rows, sessions) {
  const date = (day) => new Date(day * dayMs).toISOString().slice(0, 10);
  return {
    days: sessions.length,
    firstDate: sessions.length ? date(sessions[0].day) : null,
    lastDate: sessions.length ? date(sessions.at(-1).day) : null,
    all: summarize(rows),
    next: summarize(rows.filter((row) => row.horizon === 1)),
    perElapsed: Object.fromEntries(
      snapshots.map((age) => [
        age,
        summarize(rows.filter((row) => row.age === age)),
      ]),
    ),
  };
}

export function backtestBlocks(
  posts,
  { tuneOnly = false, fitOnly = false } = {},
) {
  const { sessions, counts } = collectSessions(posts);
  const split = Math.floor(sessions.length / 2);
  if (split <= initialDays)
    throw Error("時系列分割に十分な呼出観測日がありません。");
  const tuning = sessions.slice(0, split);
  const fitted = fitQuantiles(tuning);
  if (fitOnly) return fitted;
  const replay = [];
  for (let i = initialDays; i < split; i++) {
    measure(tuning[i], fitQuantiles(tuning.slice(0, i)), replay);
  }
  const report = {
    data: { ...counts, usableDays: sessions.length },
    tune: describe(replay, tuning.slice(initialDays)),
  };
  if (!tuneOnly) {
    const holdout = sessions.slice(split);
    const final = [];
    for (const session of holdout) measure(session, fitted, final);
    report.holdout = describe(final, holdout);
  }
  return report;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [file, flag, extra] = process.argv.slice(2);
    if (
      !file ||
      extra ||
      (flag && !["--tune-only", "--evaluate", "--fit"].includes(flag))
    ) {
      throw Error(
        "node scripts/backtest-blocks.js private/history.json [--tune-only|--evaluate|--fit]",
      );
    }
    const data = backtestBlocks(JSON.parse(readFileSync(file, "utf8")), {
      tuneOnly: flag !== "--evaluate",
      fitOnly: flag === "--fit",
    });
    console.log(
      flag === "--fit"
        ? "// Generated from aggregate call intervals by scripts/backtest-blocks.js --fit.\nexport const callQuantiles = " +
            JSON.stringify(data) +
            ";"
        : JSON.stringify(data, null, 2),
    );
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "JSON 形式を確認してください。"
        : error.message,
    );
    process.exitCode = 1;
  }
}
