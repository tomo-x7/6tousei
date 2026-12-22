import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  blockIndex,
  callPace,
  projectCallTimes,
  callTuning,
} from "../packages/train/call-model.js";
import {
  collectSessions,
  fitQuantiles,
  legacyCall,
} from "./backtest-blocks.js";
import {
  features,
  fitBlockCandidates,
  hiddenRegime,
  mean,
  paceStates,
  quantile,
} from "./block-model-candidates.js";

const warmup = 10;
const snapshots = [0, 10, 20, 30];
const modelKeys = [
  "legacy",
  "v2",
  "v2Rolling",
  "survival",
  "context",
  "kernel",
  "ewma",
  "kalman",
  "changePoint",
  "hiddenRegime",
  "huber",
  "ridge",
  "forest",
  "boosted",
  "fixedBlend",
  "selectedMedian",
  "selectedBlend",
];
const ensembleKeys = new Set(["fixedBlend", "selectedMedian", "selectedBlend"]);
const availableAtSelection = (key) =>
  key !== "v2Rolling" && !ensembleKeys.has(key);
const horizonGroup = (horizon) =>
  horizon === 1 ? "1" : horizon <= 3 ? "2–3" : "4–6";
const tunedOptions = [0.25, 0.5, 0.75, 1];

function rowsFor({ day, calls }) {
  const rows = [];
  for (let i = 0; i < calls.length - 1; i++) {
    const latest = calls[i];
    const next = calls[i + 1];
    const block = blockIndex(latest.block);
    const first = calls[0];
    for (const snapshot of snapshots) {
      const current = latest.visibleMinute + snapshot;
      if (current >= next.visibleMinute) continue;
      const visible = calls.filter((call) => call.visibleMinute <= current);
      if (visible.at(-1) !== latest || visible[0] !== first) continue;
      const observed = visible.map(blockRate).slice(1);
      const pace = callPace(first, latest);
      const tempo = observed.length
        ? (latest.minute - first.minute) / (block - blockIndex(first.block))
        : 22;
      const recent = observed.at(-1) ?? 22;
      const states = paceStates(observed);
      const shared = {
        day,
        block,
        firstCall: first,
        latest,
        current,
        pace,
        tempo,
        recent,
        states,
        snapshot,
        rates: observed.length,
        anchor: latest.minute,
        first: first.minute,
        age: current - latest.minute,
      };
      for (let j = i + 1; j < calls.length; j++) {
        const actual = calls[j];
        const horizon = blockIndex(actual.block) - block;
        if (horizon > callTuning.maxHorizon) break;
        if (actual.minute <= current) continue;
        rows.push({ ...shared, horizon, remaining: actual.minute - current });
      }
    }
  }
  return rows;
}

function blockRate(call, i, calls) {
  if (i === 0) return null;
  return (
    (call.minute - calls[i - 1].minute) /
    (blockIndex(call.block) - blockIndex(calls[i - 1].block))
  );
}

function estimate(row, fitted, frozen, rolling, native, keys) {
  const { firstCall, latest, horizon, current, pace, states } = row;
  const v2 = projectCallTimes(latest, current, pace, horizon, frozen)[
    horizon - 1
  ];
  const v2Rolling = projectCallTimes(latest, current, pace, horizon, rolling)[
    horizon - 1
  ];
  const toRemaining = (data) => ({
    point: data.call - current,
    upper: data.lateCall == null ? null : data.lateCall - current,
  });
  const rateForecast = (rate) =>
    Math.max(0, latest.minute + rate - current) + (horizon - 1) * rate;
  const candidates = {
    legacy: {
      point: legacyCall(firstCall, latest, horizon, current) - current,
    },
    v2: toRemaining(v2),
    v2Rolling: toRemaining(v2Rolling),
    ewma: { point: rateForecast(states.ewma) },
    kalman: { point: rateForecast(states.kalman) },
    changePoint: { point: rateForecast(states.changePoint) },
    hiddenRegime: { point: hiddenRegime(row) },
    ...Object.fromEntries(
      Object.entries(fitted).map(([key, predict]) => {
        const result = predict(row);
        const value =
          result && typeof result === "object" ? result : { point: result };
        return [
          key,
          {
            point:
              value.point == null
                ? v2Rolling.call - current
                : Math.max(0, value.point),
            upper: value.upper,
          },
        ];
      }),
    ),
    ...Object.fromEntries(
      Object.entries(native).map(([key, result]) => [
        key,
        { point: Math.max(0, result * horizon) },
      ]),
    ),
  };
  const componentMean = (list) =>
    mean(list.map((key) => candidates[key].point));
  candidates.fixedBlend = {
    point: componentMean(["v2Rolling", "huber", "kernel", "boosted"]),
  };
  const middle = keys.top.length ? keys.top : ["v2", "huber", "kernel"];
  candidates.selectedMedian = {
    point: quantile(
      middle.map((key) => candidates[key].point).sort((a, b) => a - b),
      0.5,
    ),
  };
  candidates.selectedBlend = {
    point:
      (1 - keys.weight) * candidates.v2.point +
      keys.weight * candidates[keys.best].point,
  };
  return candidates;
}

function selectCandidates(results, keys) {
  if (!results.length) return { top: [], best: "v2", weight: 0 };
  const error = (predict) =>
    mean(results.map((result) => Math.abs(result.actual - predict(result))));
  const eligible = keys
    .filter(availableAtSelection)
    .map((key) => [key, error((row) => row.predictions[key].point)])
    .sort((a, b) => a[1] - b[1]);
  const top = eligible.slice(0, 3).map(([key]) => key);
  const mixes = eligible
    .filter(([key]) => key !== "v2")
    .flatMap(([key]) =>
      tunedOptions.map((value) => [
        key,
        value,
        error(
          (row) =>
            (1 - value) * row.predictions.v2.point +
            value * row.predictions[key].point,
        ),
      ]),
    );
  const [best, weight] = [
    ["v2", 0, eligible.find(([key]) => key === "v2")[1]],
    ...mixes,
  ].sort((a, b) => a[2] - b[2])[0];
  return { top, best, weight };
}

function calibrate(results, keys) {
  const grouped = Map.groupBy(results, (row) => horizonGroup(row.horizon));
  return Object.fromEntries(
    [...grouped.entries()].map(([h, rows]) => [
      h,
      Object.fromEntries(
        keys.map((key) => [
          key,
          quantile(
            rows
              .map((row) => row.actual - row.predictions[key].point)
              .sort((a, b) => a - b),
            0.9,
          ),
        ]),
      ),
    ]),
  );
}

function compareNative(groups, limit) {
  const python = fileURLToPath(
    new URL("./backtest-block-ml.py", import.meta.url),
  );
  const payload = {
    warmup,
    limit,
    groups: groups.map((rows) =>
      rows.map((row) => ({
        x: features(row),
        y: row.remaining / row.horizon,
      })),
    ),
  };
  const result = spawnSync("python3", [python], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      OMP_NUM_THREADS: "1",
      OPENBLAS_NUM_THREADS: "1",
      MKL_NUM_THREADS: "1",
    },
  });
  if (result.error || result.status !== 0) {
    throw Error(
      "ネイティブ ML の比較に失敗しました。Python 依存関係を確認してください。",
    );
  }
  return JSON.parse(result.stdout);
}

function replay(groups, sessions, split, keys, limit, native) {
  let selection;
  const tuning = [];
  const final = [];
  const pastRows = groups.slice(0, warmup).flat();
  const shipped = limit > split ? fitQuantiles(sessions.slice(0, split)) : null;
  for (let i = warmup; i < limit; i++) {
    const inTune = i < split;
    if (!inTune && !selection) selection = selectCandidates(tuning, keys);
    const chosen = selection ?? selectCandidates(tuning, keys);
    const calibration = calibrate(
      inTune ? tuning : [...tuning, ...final],
      keys,
    );
    const rolling = fitQuantiles(sessions.slice(0, i));
    const frozen = inTune ? rolling : shipped;
    const fitted = fitBlockCandidates(pastRows);
    for (const [j, row] of groups[i].entries()) {
      const nativeRow = native
        ? Object.fromEntries(
            native.keys.map((key) => [
              key,
              native.predictions[i - warmup][key][j],
            ]),
          )
        : {};
      const predictions = estimate(
        row,
        fitted,
        frozen,
        rolling,
        nativeRow,
        chosen,
      );
      const offsets = calibration[horizonGroup(row.horizon)];
      for (const key of keys) {
        const entry = predictions[key];
        const offset = offsets?.[key];
        entry.calibratedUpper =
          offset == null ? null : Math.max(entry.point, entry.point + offset);
      }
      (inTune ? tuning : final).push({
        day: row.day,
        horizon: row.horizon,
        snapshot: row.snapshot,
        actual: row.remaining,
        predictions,
      });
    }
    pastRows.push(...groups[i]);
  }
  return {
    tuning,
    final,
    selection: selection ?? selectCandidates(tuning, keys),
  };
}

const round = (value) =>
  value == null ? null : Math.round(value * 1000) / 1000;
function stats(rows, key) {
  const values = rows.map((row) => row.predictions[key]);
  const errors = rows
    .map((row, i) => Math.abs(row.actual - values[i].point))
    .sort((a, b) => a - b);
  const coverage = (field, target) => {
    const residuals = rows.flatMap((row, i) => {
      const upper = values[i][field];
      return upper == null ? [] : [row.actual - upper];
    });
    return {
      n: residuals.length,
      share: residuals.length
        ? round(mean(residuals.map((residual) => Number(residual <= 0))))
        : null,
      pinball: residuals.length
        ? round(
            mean(
              residuals.map((residual) =>
                Math.max(target * residual, (target - 1) * residual),
              ),
            ),
          )
        : null,
    };
  };
  return {
    mae: errors.length ? round(mean(errors)) : null,
    p90: round(quantile(errors, 0.9)),
    nativeUpper: coverage("upper", key.startsWith("v2") ? 0.95 : 0.9),
    calibratedUpper: coverage("calibratedUpper", 0.9),
  };
}

function dayInterval(rows, key, reference) {
  const byDay = Map.groupBy(rows, (row) => row.day);
  const differences = [...byDay.values()].map((rs) => {
    const sum = rs.reduce(
      (acc, row) =>
        acc +
        Math.abs(row.actual - row.predictions[key].point) -
        Math.abs(row.actual - row.predictions[reference].point),
      0,
    );
    return { sum, count: rs.length };
  });
  let seed = 99997;
  const boot = Array.from({ length: 1200 }, () => {
    let total = 0;
    let n = 0;
    for (let i = 0; i < differences.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const pair =
        differences[Math.floor((seed / 4294967296) * differences.length)];
      total += pair.sum;
      n += pair.count;
    }
    return total / n;
  }).sort((a, b) => a - b);
  return [round(quantile(boot, 0.025)), round(quantile(boot, 0.975))];
}

function describe(rows, keys) {
  const groups = Map.groupBy(rows, (row) => horizonGroup(row.horizon));
  const elapsed = Map.groupBy(rows, (row) => row.snapshot);
  return {
    n: rows.length,
    days: new Set(rows.map((row) => row.day)).size,
    all: Object.fromEntries(
      keys.map((key) => [
        key,
        {
          ...stats(rows, key),
          pairedMaeDifferenceVsV2Interval: dayInterval(rows, key, "v2"),
        },
      ]),
    ),
    horizons: Object.fromEntries(
      [...groups].map(([name, group]) => [
        name,
        {
          n: group.length,
          models: Object.fromEntries(
            keys.map((key) => [key, stats(group, key)]),
          ),
        },
      ]),
    ),
    elapsed: Object.fromEntries(
      [...elapsed].map(([name, group]) => [
        name,
        {
          n: group.length,
          models: Object.fromEntries(
            keys.map((key) => [key, stats(group, key)]),
          ),
        },
      ]),
    ),
  };
}

export function backtestBlockModels(
  posts,
  { evaluate = false, nativeML = false } = {},
) {
  const { sessions, counts } = collectSessions(posts);
  const split = Math.floor(sessions.length / 2);
  if (split <= warmup)
    throw Error("時系列分割に十分な呼出観測日がありません。");
  const limit = evaluate ? sessions.length : split;
  const groups = sessions.slice(0, limit).map(rowsFor);
  if (groups.slice(0, warmup).every((rows) => rows.length === 0)) {
    throw Error("初期学習に使える呼出予測時点がありません。");
  }
  const native = nativeML ? compareNative(groups, limit) : null;
  const keys = [...modelKeys, ...(native?.keys ?? [])];
  const { tuning, final, selection } = replay(
    groups,
    sessions,
    split,
    keys,
    limit,
    native,
  );
  return {
    data: { ...counts, usableDays: sessions.length },
    selection,
    tune: describe(tuning, keys),
    ...(evaluate
      ? { historyReused: true, evaluation: describe(final, keys) }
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
        (flag) => !["--tune-only", "--evaluate", "--native-ml"].includes(flag),
      ) ||
      (flags.includes("--tune-only") && flags.includes("--evaluate"))
    ) {
      throw Error(
        "node scripts/backtest-block-models.js private/history.json [--tune-only|--evaluate] [--native-ml]",
      );
    }
    const report = backtestBlockModels(JSON.parse(readFileSync(file, "utf8")), {
      evaluate: flags.includes("--evaluate"),
      nativeML: flags.includes("--native-ml"),
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "JSON 形式を確認してください。"
        : error.message,
    );
    process.exitCode = 1;
  }
}
