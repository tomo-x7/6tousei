import { readFileSync } from "node:fs";
import { prePrepEligible } from "./pre-prep-timing.js";

const alpha = 0.2;
const fields = ["start", "signup"];
const end = 30 * 60;
const day = 86_400_000;
const stage = (minute) =>
  minute < 720
    ? "morning"
    : minute < 1080
      ? "afternoon"
      : minute < 1260
        ? "earlyNight"
        : "lateNight";
const round = (value) => (value == null ? null : Number(value.toFixed(3)));

function weightedInterval(row, field) {
  const index = field === "start" ? 1 : 2;
  const points = row.past
    .filter(
      (sample) =>
        sample[index] != null &&
        sample[index] >= row.time &&
        sample[index] < end &&
        sample[0] < row.targetDay &&
        row.targetDay - sample[0] <= 56,
    )
    .map((sample) => {
      const age = row.targetDay - sample[0];
      return [sample[index], 2 ** (-age / 35) * (age % 7 === 0 ? 2 : 1)];
    })
    .sort((a, b) => a[0] - b[0]);
  if (points.length < 5) return null;
  const total = points.reduce((sum, [, weight]) => sum + weight, 0);
  const q = (p) => {
    let weight = 0;
    return points.find(([, value]) => (weight += value) >= p * total)[0];
  };
  return {
    bounds: [q(alpha / 2), q(1 - alpha / 2)],
    n: points.length,
    effectiveN:
      total ** 2 / points.reduce((sum, [, weight]) => sum + weight ** 2, 0),
  };
}

function calibratedInterval(row, field, past, sameStage) {
  const available = past.filter(
    (reference) =>
      reference.targetDay < row.targetDay &&
      reference.observedAt != null &&
      reference.observedAt <= row.at &&
      (!sameStage || stage(reference.time) === stage(row.time)),
  );
  const errors = available
    .map((reference) =>
      Math.abs(reference.baseline[field] - reference.labels[field]),
    )
    .sort((a, b) => a - b);
  // With fewer than five released dates, report no useful calibrated interval.
  const index = Math.ceil((errors.length + 1) * (1 - alpha)) - 1;
  if (errors.length < 5 || index >= errors.length) return null;
  const center = row.baseline[field];
  return {
    bounds: [
      Math.max(row.time, center - errors[index]),
      center + errors[index],
    ],
    n: errors.length,
    effectiveN: errors.length,
  };
}

function firstByDay(rows, byStage = false) {
  const byKey = new Map();
  for (const row of rows) {
    const key = row.targetDay + (byStage ? ":" + stage(row.time) : "");
    if (!byKey.has(key)) byKey.set(key, row);
  }
  return [...byKey.values()];
}

function wilson(k, n) {
  const z = 1.959964;
  const p = k / n;
  const center = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const margin =
    (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / (1 + (z * z) / n);
  return [round(center - margin), round(center + margin)];
}

function metrics(rows, name) {
  const answered = rows.filter((row) => row[name]);
  if (!answered.length) return { n: 0 };
  const mean = (values) =>
    round(values.reduce((a, b) => a + b, 0) / values.length);
  let covered = 0,
    early = 0,
    late = 0;
  const widths = [],
    scores = [];
  for (const row of answered) {
    const [low, high] = row[name].bounds;
    covered += Number(row.actual >= low && row.actual <= high);
    early += Number(row.actual < low);
    late += Number(row.actual > high);
    widths.push(high - low);
    scores.push(
      high -
        low +
        (2 / alpha) *
          (Math.max(low - row.actual, 0) + Math.max(row.actual - high, 0)),
    );
  }
  return {
    n: answered.length,
    covered,
    early,
    late,
    rate: round(covered / answered.length),
    wilson95: wilson(covered, answered.length),
    widthMinutes: mean(widths),
    intervalScore: mean(scores),
    meanCalibrationN: mean(answered.map((row) => row[name].n)),
    meanEffectiveN: mean(answered.map((row) => row[name].effectiveN)),
  };
}

function cohort(rows) {
  const names = ["empirical", "pooledResidual", "stageResidual"];
  const common = rows.filter((row) => names.every((name) => row[name]));
  return {
    n: rows.length,
    publicationProxy: rows.filter((row) => row.source === "publication").length,
    announcementProxy: rows.filter((row) => row.source === "announcement")
      .length,
    manual: rows.filter((row) => row.source === "manual").length,
    supportedByOperation: rows.filter((row) => row.operation).length,
    supportedByA: rows.filter((row) => row.beforeA).length,
    methods: Object.fromEntries(
      names.map((name) => [name, metrics(rows, name)]),
    ),
    common: Object.fromEntries(
      names.map((name) => [name, metrics(common, name)]),
    ),
  };
}

function evaluate(rows, field, split) {
  const eligible = rows.filter(
    (row) =>
      !row.horizon &&
      row.originType === "fixed" &&
      row.labels[field] > row.time &&
      prePrepEligible({
        ...row,
        status: row.state === "unannounced" ? "unknown" : "known",
        minute: row.time,
      }),
  );
  const known = eligible.filter((row) => row.baseline[field] != null);
  const before = known.filter(
    (row) =>
      row.targetDay < split &&
      row.observedAt != null &&
      row.observedAt <= split * day - 10_800_000,
  );
  const pooled = firstByDay(before);
  const staged = firstByDay(before, true);
  const evaluated = known
    .filter((row) => row.targetDay >= split)
    .map((row) => ({
      ...row,
      actual: row.labels[field],
      source: row.evidence[field],
      operation: row.evidence.open === "operation",
      beforeA: row.evidence.referenceFirstA > row.time,
      empirical: weightedInterval(row, field),
      pooledResidual: calibratedInterval(row, field, pooled, false),
      stageResidual: calibratedInterval(row, field, staged, true),
    }));
  const first = firstByDay(evaluated);
  const byStage = Object.fromEntries(
    ["morning", "afternoon", "earlyNight", "lateNight"].map((key) => [
      key,
      cohort(firstByDay(evaluated.filter((r) => stage(r.time) === key))),
    ]),
  );
  return {
    eligible: {
      snapshots: eligible.filter((row) => row.targetDay >= split).length,
      days: new Set(
        eligible
          .filter((row) => row.targetDay >= split)
          .map((row) => row.targetDay),
      ).size,
      baselineSnapshots: evaluated.length,
    },
    calibrationDays: pooled.length,
    earliestPerDay: cohort(first),
    exclusionSensitivity: {
      noShopPostsAtEarliest: cohort(first.filter((r) => !r.sameDayShopPost)),
      noCallsAtEarliest: cohort(first.filter((r) => !r.hasCalls)),
      operationalEvidence: cohort(first.filter((r) => r.operation)),
      beforeDocumentedA: cohort(first.filter((r) => r.beforeA)),
      explicitField: cohort(first.filter((r) => r.source !== "publication")),
    },
    byStage,
  };
}

try {
  const [path, from = "2026-10-01"] = process.argv.slice(2);
  const split = Date.parse(from) / day;
  if (!path || !Number.isInteger(split))
    throw Error(
      "node scripts/audit-pre-prep-interval.js private/timing-replay.json [評価開始日]",
    );
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!data.useCallOpening)
    throw Error("timing-replay.js --pre-prep で再現してください");
  const rows = [...data.rows].sort((a, b) => a.at - b.at);
  console.log(
    JSON.stringify(
      Object.fromEntries(
        fields.map((field) => [field, evaluate(rows, field, split)]),
      ),
      null,
      2,
    ),
  );
} catch (error) {
  console.error(
    error instanceof SyntaxError
      ? "入力の形式を確認してください"
      : error.message,
  );
  process.exitCode = 1;
}
