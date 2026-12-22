import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { callBlocksAt, forecast } from "../apps/worker/src/forecast.js";
import { timingCandidate, todayOpenModel } from "../apps/worker/src/tuning.js";
import { buildForecastData, serviceDate } from "./forecast-data.js";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const shops = ["menya6tousei", "oyobidashi6star"];
const median = (xs) => quantile(xs, 0.5);
const quantile = (xs, q) =>
  xs.slice().sort((a, b) => a - b)[Math.ceil(xs.length * q) - 1] ?? null;
const average = (xs) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const round = (x) => (x == null ? null : Math.round(x * 100) / 100);
const queue = /お並び|おならび|整列|集合|列に|店頭|店前|お待ち/;
const unrelated = /^(?:@|RT |昨日)|催事|出店|通販|宅麺|明日|明後日|先日|週末/;
const signupText = /記帳|きちょう/;

function traceKind(post) {
  const text = post.text.normalize("NFKC").trim();
  if (unrelated.test(text) || callBlocksAt(text, post.ms).length) return null;
  if (queue.test(text)) return "queue";
  if (post.account === shops[1]) return "callText";
  return signupText.test(text) ? null : "shopUpdate";
}

function bootstrap(rows, key) {
  if (rows.length < 5) return null;
  const differences = rows.map(
    (row) =>
      Math.abs(row.actual - row.predicted[key]) -
      Math.abs(row.actual - row.predicted.clipped),
  );
  let seed = 17831;
  const samples = Array.from({ length: 1600 }, () => {
    let sum = 0;
    for (let i = 0; i < differences.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      sum += differences[Math.floor((seed / 4294967296) * differences.length)];
    }
    return sum / differences.length;
  });
  return [round(quantile(samples, 0.025)), round(quantile(samples, 0.975))];
}

function describe(rows) {
  const keys = ["v3", "clipped", "signupSurvival", "traceDelay", "traceBlend"];
  return {
    n: rows.length,
    dates: new Set(rows.map((r) => r.date)).size,
    remainingP50: median(rows.map((r) => r.actual - r.minute)),
    remainingP90: quantile(
      rows.map((r) => r.actual - r.minute),
      0.9,
    ),
    models: Object.fromEntries(
      keys.map((key) => {
        const errors = rows.map((r) => Math.abs(r.actual - r.predicted[key]));
        return [
          key,
          {
            mae: round(average(errors)),
            p90: quantile(errors, 0.9),
            used: rows.filter((r) => r.used[key]).length,
            pairedDifferenceCI: bootstrap(rows, key),
          },
        ];
      }),
    ),
  };
}

function firstBy(rows, key) {
  const seen = new Set();
  return rows.filter((row) => {
    const value = key(row);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

function originRows(data, target) {
  const midnight = Date.parse(target.date + "T00:00:00+09:00");
  const today = data.posts.filter((p) => serviceDate(p.ms) === target.date);
  const seenAt = (p) => Math.max(p.ms, p.firstSeenAt ?? p.ms);
  const firstCall = target.calls[0]?.minute ?? Infinity;
  const byTime = new Map();
  const add = (at, name) => {
    const names = byTime.get(at) ?? new Set();
    names.add(name);
    byTime.set(at, names);
  };
  for (const offset of [0, 15, 30, 45])
    add(midnight + (target.signup + offset) * MINUTE, "clock" + offset);
  for (const p of today) {
    const classified = traceKind(p);
    add(seenAt(p), "receipt");
    if (classified) add(seenAt(p), classified);
  }
  const rows = [];
  let detected = false;
  for (const [at, names] of [...byTime].sort(([a], [b]) => a - b)) {
    const minute = Math.floor((at - midnight) / MINUTE);
    if (
      minute < target.signup ||
      minute >= Math.min(target.start, firstCall) ||
      serviceDate(at) !== target.date
    )
      continue;
    const visible = shops.flatMap((account, i) =>
      data.posts
        .filter((p) => p.account === account && seenAt(p) <= at)
        .slice(i ? -90 : -260)
        .map((p) =>
          p.hints && Math.max(seenAt(p), p.analyzedAt ?? p.ms) > at
            ? { ...p, hints: undefined }
            : p,
        ),
    );
    const [value] = forecast(visible, new Date(at), {
      timingModel: timingCandidate,
      openModel: todayOpenModel,
      useCallOpening: true,
    });
    if (
      value.status !== "open" ||
      value.calls.length ||
      value.start == null ||
      !value.estimatedStart ||
      value.signup !== target.signup ||
      value.estimatedSignup ||
      value.signupStatus !== "started"
    )
      continue;
    if (!detected) names.add("observedSignup");
    for (const name of names) {
      if (
        name === "receipt" ||
        (!detected && ["queue", "callText", "shopUpdate"].includes(name))
      )
        continue;
      rows.push({
        kind: name,
        at,
        minute,
        date: target.date,
        signup: target.signup,
        actual: target.start,
        baseline: value.start,
        lead: target.start - minute,
      });
    }
    detected = true;
  }
  return firstBy(rows, (r) => r.kind);
}

export function replayPreATraces(input, { split = "2026-10-01" } = {}) {
  const newest = input.reduce(
    (last, p) => Math.max(last, Date.parse(p.createdAt)),
    0,
  );
  const data = buildForecastData(input, { now: new Date(newest) });
  const usable = data.days.filter(
    (d) =>
      d.open &&
      d.startEvidence === "announcement" &&
      !d.startApproximate &&
      d.signup != null &&
      d.signup < d.start &&
      d.observedAt != null &&
      (d.signupEvidence === "publication" ||
        d.signupEvidence === "announcement"),
  );
  const ready = new Map();
  let cursor = 0;
  let received = 0;
  for (const at of [...new Set(usable.map((r) => r.observedAt))].sort(
    (a, b) => a - b,
  )) {
    while (cursor < data.posts.length && data.posts[cursor].ms <= at) {
      const post = data.posts[cursor++];
      received = Math.max(received, post.ms, post.firstSeenAt ?? 0);
    }
    ready.set(at, Math.max(at, received));
  }
  const labels = usable.map((row) => ({
    ...row,
    observedAt: ready.get(row.observedAt),
  }));
  const traced = usable.flatMap((target) => originRows(data, target));
  const labelMap = new Map(labels.map((label) => [label.date, label]));
  for (const row of traced) {
    const elapsed = row.minute - row.signup;
    const prior = labels.filter(
      (d) =>
        d.date < row.date &&
        d.observedAt <= row.at &&
        row.at - d.observedAt <= 270 * DAY &&
        d.start - d.signup > elapsed &&
        d.signup < 1020 === row.signup < 1020,
    );
    const delays = traced.filter(
      (r) =>
        r.kind === row.kind &&
        r.date < row.date &&
        labelMap.get(r.date).observedAt <= row.at &&
        row.at - labelMap.get(r.date).observedAt <= 270 * DAY,
    );
    const signupPoint =
      prior.length >= 5
        ? row.signup + median(prior.map((d) => d.start - d.signup))
        : null;
    const tracePoint =
      delays.length >= 5
        ? row.minute + median(delays.map((r) => r.lead))
        : null;
    const clipped = Math.max(row.minute, row.baseline);
    row.predicted = {
      v3: row.baseline,
      clipped,
      signupSurvival: signupPoint ?? clipped,
      traceDelay: tracePoint ?? clipped,
      traceBlend:
        tracePoint == null ? clipped : Math.round((clipped + tracePoint) / 2),
    };
    row.used = {
      signupSurvival: signupPoint != null,
      traceDelay: tracePoint != null,
      traceBlend: tracePoint != null,
    };
  }
  const labelsSummary = {
    strictSignupAndStart: usable.length,
    strictWithLetterCall: usable.filter((d) => d.calls.length).length,
    strictObservedOrigins: new Set(traced.map((r) => r.date)).size,
    archiveDays: data.days.length,
  };
  const groups = (rows) =>
    Object.fromEntries(
      [
        "observedSignup",
        "clock0",
        "clock15",
        "clock30",
        "clock45",
        "queue",
        "callText",
        "shopUpdate",
      ].map((kind) => [kind, describe(rows.filter((r) => r.kind === kind))]),
    );
  return {
    labels: labelsSummary,
    tune: groups(traced.filter((r) => r.date < split)),
    evaluation: groups(traced.filter((r) => r.date >= split)),
    shorterSignupLeadSensitivity: {
      tune: groups(
        traced.filter((r) => r.date < split && r.actual - r.signup <= 180),
      ),
      evaluation: groups(
        traced.filter((r) => r.date >= split && r.actual - r.signup <= 180),
      ),
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [source, split] = process.argv.slice(2);
    if (!source || (split && !/^\d{4}-\d{2}-\d{2}$/.test(split)))
      throw Error("入力ファイルと評価開始日を確認してください。");
    const posts = JSON.parse(readFileSync(source, "utf8"));
    console.log(JSON.stringify(replayPreATraces(posts, { split }), null, 2));
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "履歴の JSON 形式を確認してください。"
        : error.message,
    );
    process.exitCode = 1;
  }
}
