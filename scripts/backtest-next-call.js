import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  blockIndex as index,
  callPace,
  projectCallTimes,
} from "../packages/train/call-model.js";
import { nextCallPoint, nextCallTuning } from "../packages/train/next-call.js";
import { callQuantiles } from "../packages/train/call-quantiles.js";
import { forecast } from "../apps/worker/src/forecast.js";
import { collectSessions, fitQuantiles } from "./backtest-blocks.js";
import { hiddenRegime, paceStates } from "./block-model-candidates.js";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const WARMUP = 10;
const AGES = [0, 10, 20, 30, 40];
const START_HOURS = [18, 20, 22];
const clamp = (x, lower, upper) => Math.min(upper, Math.max(lower, x));
const average = (xs) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const percentile = (xs, p) =>
  xs.slice().sort((a, b) => a - b)[Math.ceil(xs.length * p) - 1] ?? null;
const round = (n) => (n == null ? null : Math.round(n * 1000) / 1000);

function nextAnchors(session) {
  const { day, calls } = session;
  return calls.flatMap((latest, i) => {
    const next = calls[i + 1];
    if (!next || index(next.block) !== index(latest.block) + 1) return [];
    const prefix = calls.slice(0, i + 1);
    const intervals = prefix
      .slice(1)
      .map(
        (call, j) =>
          (call.minute - prefix[j].minute) /
          (index(call.block) - index(prefix[j].block)),
      );
    return [
      {
        day,
        latest,
        next,
        prefix,
        calls,
        block: index(latest.block),
        delay: next.minute - latest.minute,
        visibleDelay: next.visibleMinute - latest.minute,
        tempo: average(intervals) ?? 22,
        states: paceStates(intervals),
      },
    ];
  });
}

function conditionalQuantile(observed, target, age, context) {
  let weight = 0;
  const histogram = new Map();
  for (const prior of observed) {
    if (prior.visibleDelay <= age || prior.delay <= age) continue;
    const proximity = context
      ? Math.exp(
          -Math.abs(target.block - prior.block) / 5 -
            Math.abs(target.tempo - prior.tempo) / 8 -
            Math.abs(target.latest.minute - prior.latest.minute) / 120,
        )
      : 0;
    const w = context
      ? (0.25 + proximity) * Math.exp(-(target.day - prior.day) / 100)
      : 1;
    histogram.set(prior.delay, (histogram.get(prior.delay) ?? 0) + w);
    weight += w;
  }
  if (weight < 6) return null;
  const sorted = [...histogram.entries()].sort((a, b) => a[0] - b[0]);
  let median;
  let upper;
  let sum = 0;
  for (const [time, w] of sorted) {
    sum += w;
    if (median == null && sum >= weight / 2) median = time;
    if (upper == null && sum >= weight * 0.95) upper = time;
  }
  return {
    median: target.latest.minute + median,
    upper: target.latest.minute + upper,
  };
}

function nextRows(
  anchors,
  prior,
  quantiles,
  ages = AGES,
  frozen = prior,
  runtimeMedians,
) {
  const rows = [];
  for (const anchor of anchors) {
    const { day, prefix, latest, next, calls, states } = anchor;
    const pace = callPace(prefix[0], latest);
    for (const age of ages) {
      const current = latest.visibleMinute + age;
      if (next.minute <= current || next.visibleMinute <= current) continue;
      const visible = calls.filter((call) => call.visibleMinute <= current);
      if (visible.length !== prefix.length || visible.at(-1) !== latest)
        continue;
      const projections = projectCallTimes(latest, current, pace, 2, quantiles);
      const { call, lateCall } = projections[0];
      const elapsed = current - latest.minute;
      const hazard = conditionalQuantile(prior, anchor, elapsed, false);
      const contextual = conditionalQuantile(prior, anchor, elapsed, true);
      const fixedHazard =
        frozen === prior
          ? hazard
          : conditionalQuantile(frozen, anchor, elapsed, false);
      const hmm = current + hiddenRegime({ age: elapsed, horizon: 1, states });
      const mix = (point) => Math.round((point + call) / 2);
      rows.push({
        day,
        age,
        block: anchor.block,
        actual: next.minute,
        nativeUpper: lateCall,
        points: {
          v2: call,
          runtime: nextCallPoint(
            prefix,
            current,
            projections,
            undefined,
            runtimeMedians,
          ),
          empirical: hazard?.median ?? call,
          empiricalFrozen: fixedHazard?.median ?? call,
          contextual: contextual?.median ?? call,
          regime: Math.round(hmm),
          blendEmpirical: mix(hazard?.median ?? call),
          blendRegime: mix(hmm),
        },
        uppers: {
          empirical95: hazard?.upper ?? null,
          context95: contextual?.upper ?? null,
        },
      });
    }
  }
  return rows;
}

const abs = (r, key) => Math.abs(r.actual - r.points[key]);
function stats(rows, key, risk = "nativeUpper") {
  const err = rows.map((r) => abs(r, key));
  const supported = rows.filter((r) => r[risk] != null);
  return {
    n: rows.length,
    days: new Set(rows.map((r) => r.day)).size,
    mae: round(average(err)),
    p90: percentile(err, 0.9),
    upperN: supported.length,
    upperCoverage: round(
      average(
        supported.map((r) =>
          Number(r.actual <= Math.max(r[risk], r.points[key])),
        ),
      ),
    ),
  };
}

const keys = [
  "v2",
  "empirical",
  "contextual",
  "regime",
  "blendEmpirical",
  "blendRegime",
];

function choose(rows) {
  const baseline = stats(rows, "v2");
  if (baseline.n < 35 || baseline.days < 8) return "v2";
  const candidates = keys
    .slice(1)
    .map((key) => [key, stats(rows, key)])
    .filter(([, s]) => s.mae <= baseline.mae - 0.3 && s.p90 <= baseline.p90)
    .sort((a, b) => a[1].mae - b[1].mae);
  return candidates[0]?.[0] ?? "v2";
}

function selectedModel(rows) {
  return Object.fromEntries(
    AGES.map((age) => [age, choose(rows.filter((r) => r.age === age))]),
  );
}

function interval(rows, key = "gated") {
  const byDay = Map.groupBy(rows, (r) => r.day);
  if (!byDay.size) return [null, null];
  const differences = [...byDay.values()].map((day) => ({
    error: day.reduce((a, r) => a + abs(r, key) - abs(r, "v2"), 0),
    n: day.length,
  }));
  let random = 123454321;
  const samples = Array.from({ length: 2000 }, () => {
    let difference = 0;
    let total = 0;
    for (let i = 0; i < differences.length; i++) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      const sample =
        differences[Math.floor((random / 4294967296) * differences.length)];
      difference += sample.error;
      total += sample.n;
    }
    return difference / total;
  });
  return [round(percentile(samples, 0.025)), round(percentile(samples, 0.975))];
}

function reportNext(rows) {
  const groups = {
    all: rows,
    firstBlocks: rows.filter((r) => r.block <= 2),
    middleBlocks: rows.filter((r) => r.block > 2 && r.block <= 7),
    laterBlocks: rows.filter((r) => r.block > 7),
    ...Object.fromEntries(
      AGES.map((age) => [age, rows.filter((r) => r.age === age)]),
    ),
  };
  return Object.fromEntries(
    Object.entries(groups).map(([group, items]) => [
      group,
      {
        ...Object.fromEntries(
          [...keys, "gated", "gatedFrozen", "runtime"].map((key) => [
            key,
            stats(items, key),
          ]),
        ),
        pairedMaeDifferenceInterval: interval(items),
        runtimePairedMaeDifferenceInterval: interval(items, "runtime"),
        nativeUpperByModel: stats(items, "v2").upperCoverage,
        modeledUpper: Object.fromEntries(
          ["empirical95", "context95"].map((key) => {
            const matched = items.filter((r) => r.uppers[key] != null);
            return [
              key,
              {
                n: matched.length,
                coverage: round(
                  average(
                    matched.map((r) => Number(r.actual <= r.uppers[key])),
                  ),
                ),
              },
            ];
          }),
        ),
      },
    ]),
  );
}

function firstCallRows(sessions, posts) {
  const sorted = posts
    .map((p) => {
      const created = Date.parse(p.createdAt);
      const firstSeen = Number.isFinite(p.firstSeenAt)
        ? p.firstSeenAt
        : Date.parse(p.firstSeenAt);
      const visibleAt =
        (p.initial === 0 || p.initial === false) && Number.isFinite(firstSeen)
          ? Math.max(created, firstSeen)
          : created;
      return { ...p, visibleAt };
    })
    .sort((a, b) => a.visibleAt - b.visibleAt);
  let cursor = 0;
  return sessions.map(({ day, calls }) => {
    const a = calls[0];
    if (a.block !== "A") return [];
    const midnight = day * DAY - 9 * 60 * MINUTE;
    return START_HOURS.flatMap((hour) => {
      if (a.minute <= hour * 60) return [];
      const at = midnight + hour * 60 * MINUTE;
      while (cursor < sorted.length && sorted[cursor].visibleAt <= at) cursor++;
      const [result] = forecast(sorted.slice(0, cursor), new Date(at), {
        useAI: false,
      });
      if (
        !["unknown", "open"].includes(result.status) ||
        result.calls.length ||
        result.signupStatus === "free" ||
        result.start == null
      )
        return [];
      return [
        {
          day,
          hour,
          actual: a.minute,
          start: result.start,
          estimated: result.estimatedStart,
          v2: Math.max(hour * 60, result.start),
        },
      ];
    });
  });
}

function reportFirst(rows) {
  return Object.fromEntries(
    START_HOURS.map((hour) => {
      const pairs = rows.filter((r) => r.hour === hour);
      const statsBy = (group) =>
        Object.fromEntries(
          ["v2", "empirical", "shift", "blend"].map((key) => {
            const err = group.map((r) => abs(r, key));
            return [
              key,
              {
                n: group.length,
                mae: round(average(err)),
                p90: percentile(err, 0.9),
              },
            ];
          }),
        );
      return [
        hour,
        {
          all: statsBy(pairs),
          announced: statsBy(pairs.filter((r) => !r.estimated)),
          estimated: statsBy(pairs.filter((r) => r.estimated)),
        },
      ];
    }),
  );
}

function fitRuntimeMedians(calibration) {
  const { empiricalFrom, regimeFrom } = nextCallTuning;
  return Array.from({ length: regimeFrom - empiricalFrom }, (_, i) => {
    const age = empiricalFrom + i;
    return percentile(
      calibration
        .filter((anchor) => anchor.delay > age && anchor.visibleDelay > age)
        .map((anchor) => anchor.delay),
      0.5,
    );
  });
}

export function nextCallBench(
  posts,
  { evaluate = false, legacyParser = false, fit = false } = {},
) {
  const { sessions, counts } = collectSessions(posts, { legacyParser });
  const split = Math.floor(sessions.length / 2);
  if (split <= WARMUP)
    throw Error("時系列分割に十分な呼出観測日がありません。");
  const usable = sessions.slice(0, evaluate ? sessions.length : split);
  const anchors = usable.map(nextAnchors);
  if (fit) return fitRuntimeMedians(anchors.slice(0, split).flat());
  const firstCall = firstCallRows(usable, posts);
  const tuning = [];
  const evaluation = [];
  const between = [];
  const firstTuning = [];
  const firstEvaluation = [];
  let fixed;
  const calibration = anchors.slice(0, split).flat();
  for (let i = WARMUP; i < usable.length; i++) {
    const final = i >= split;
    const chosen = final
      ? (fixed ??= selectedModel(tuning))
      : selectedModel(tuning);
    const quantiles = final
      ? callQuantiles
      : fitQuantiles(sessions.slice(0, i));
    const prior = anchors.slice(0, i).flat();
    for (const row of nextRows(
      anchors[i],
      prior,
      quantiles,
      AGES,
      final ? calibration : prior,
      final ? undefined : fitRuntimeMedians(prior),
    )) {
      const key = chosen[row.age];
      row.points.gated = row.points[key];
      row.points.gatedFrozen =
        row.points[key === "empirical" ? "empiricalFrozen" : key];
      (final ? evaluation : tuning).push(row);
    }
    if (final) {
      for (const row of nextRows(
        anchors[i],
        prior,
        quantiles,
        [21, 25, 29, 31, 35, 39],
      )) {
        row.points.gated = row.points[chosen[Math.floor(row.age / 10) * 10]];
        between.push(row);
      }
    }
    const pastA = firstCall.slice(0, i).flat();
    for (const row of firstCall[i]) {
      const seen = pastA.filter((r) => r.hour === row.hour);
      const same = seen.filter((r) => r.estimated === row.estimated);
      const offset = percentile(
        (same.length >= 6 ? same : seen).map((r) =>
          clamp(r.actual - r.start, -90, 90),
        ),
        0.5,
      );
      const empirical =
        percentile(
          seen.map((r) => r.actual),
          0.5,
        ) ?? row.v2;
      const shift = Math.max(row.hour * 60, row.start + (offset ?? 0));
      row.points = {
        v2: row.v2,
        empirical,
        shift,
        blend: Math.round((empirical + shift) / 2),
      };
      (final ? firstEvaluation : firstTuning).push(row);
    }
  }
  const robustness = (rows) => ({
    v2: stats(rows, "v2"),
    gated: stats(rows, "gated"),
    runtime: stats(rows, "runtime"),
    runtimePairedMaeDifferenceInterval: interval(rows, "runtime"),
    pairedMaeDifferenceInterval: interval(rows),
  });
  const evalDays = sessions.slice(split);
  const middle = evalDays[Math.floor(evalDays.length / 2)].day;
  return {
    source: { ...counts, usableDays: sessions.length, legacyParser },
    selectedByAge: fixed ?? selectedModel(tuning),
    tune: reportNext(tuning),
    firstTune: reportFirst(firstTuning),
    ...(evaluate
      ? {
          evaluationReusesHistory: true,
          evaluation: reportNext(evaluation),
          sensitivity: {
            firstHalf: robustness(evaluation.filter((row) => row.day < middle)),
            secondHalf: robustness(
              evaluation.filter((row) => row.day >= middle),
            ),
            between: Object.fromEntries(
              [...Map.groupBy(between, (row) => row.age)].map(([age, rows]) => [
                age,
                robustness(rows),
              ]),
            ),
          },
          firstEvaluation: reportFirst(firstEvaluation),
        }
      : {}),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [file, ...flags] = process.argv.slice(2);
    if (
      !file ||
      flags.some(
        (flag) =>
          !["--tune-only", "--evaluate", "--legacy-parser", "--fit"].includes(
            flag,
          ),
      )
    ) {
      throw Error(
        "node scripts/backtest-next-call.js private/history.json [--tune-only|--evaluate|--fit] [--legacy-parser]",
      );
    }
    const data = JSON.parse(readFileSync(file, "utf8"));
    const fit = flags.includes("--fit");
    const result = nextCallBench(data, {
      evaluate: flags.includes("--evaluate"),
      legacyParser: flags.includes("--legacy-parser"),
      fit,
    });
    console.log(
      fit
        ? "// Generated by scripts/backtest-next-call.js --fit.\nexport const nextCallMedians = " +
            JSON.stringify(result) +
            ";"
        : JSON.stringify(result, null, 2),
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
