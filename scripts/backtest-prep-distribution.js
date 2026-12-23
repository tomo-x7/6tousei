import { readFileSync } from "node:fs";
import { timingReplay } from "./timing-replay.js";
import { timingAccuracy } from "./timing-accuracy.js";
import { beforePrepDistribution } from "../apps/worker/src/tuning.js";
import {
  eligibleBeforePrep,
  timingDistribution,
} from "../apps/worker/src/prep-distribution.js";

const condition = (r) => ({
  ...r,
  day: r.targetDay,
  minute: r.time,
  prepSeen: r.observedPrep,
  status: r.state === "unannounced" ? "unknown" : "known",
});
const boundary = (date) => Date.parse(date + "T06:00:00+09:00");
const cut = boundary("2026-10-01");
const modern = boundary("2026-06-06");
const base = {
  maxAge: 56,
  halfLife: 21,
  weekdayWeight: 1.5,
  smoothing: 30,
  minDays: 5,
};
const candidates = {
  empirical: { ...base, smoothing: 0 },
  soft: beforePrepDistribution,
  softShort: { ...base, pastHalfLife: 120, shortest: true },
  recent: { ...base, halfLife: 10, pastHalfLife: 90 },
  hard: { ...base, futureOnly: true },
};
const firstPerDay = (rows) => [
  ...new Map([...rows].reverse().map((r) => [r.targetDay, r])).values(),
];
const round = (n) => Number(n.toFixed(3));
const mean = (a) => a.reduce((sum, n) => sum + n, 0) / a.length;
const quantile = (values, q) =>
  [...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1];
const fields = ["start", "signup"];
const bands = {
  first: () => true,
  daytime: (r) => r.time < 17 * 60,
  evening: (r) => r.time >= 17 * 60,
};

function residualBounds(training, field) {
  const errors = firstPerDay(training)
    .filter((r) => r.baseline[field] != null)
    .map((r) => r.labels[field] - r.baseline[field]);
  if (errors.length < 5) return null;
  return [quantile(errors, 0.1), quantile(errors, 0.9)];
}

function report(rows, field, name, offsets) {
  const supported = rows.flatMap((r) => {
    const picked = r.distributions[name];
    const point = r.baseline[field];
    if (picked) return [{ r, ...picked }];
    if (point == null) return [];
    if (name === "fixedHour")
      return [
        {
          r,
          from: Math.max(360, point - 60),
          to: Math.min(1800, point + 60),
          median: point,
        },
      ];
    if (name === "residual" && offsets)
      return [
        {
          r,
          from: Math.min(1800, Math.max(360, point + offsets[0])),
          to: Math.min(1800, Math.max(360, point + offsets[1])),
          median: point,
        },
      ];
    return [];
  });
  if (!supported.length) return { eligible: rows.length, n: 0 };
  const loss = ({ r, from, to }) => {
    const actual = r.labels[field];
    return (
      to - from + 10 * (Math.max(0, from - actual) + Math.max(0, actual - to))
    );
  };
  const both = supported.filter(({ r }) => Number.isFinite(r.baseline[field]));
  const withHours = supported.filter((row) => row.likelyHours);
  const accuracy = (errors) => {
    const stats = timingAccuracy(errors);
    return (
      stats && { mae: round(stats.mae), within30Pct: round(stats.within30Pct) }
    );
  };
  return {
    eligible: rows.length,
    n: supported.length,
    days: new Set(supported.map(({ r }) => r.targetDay)).size,
    covered: supported.filter(
      ({ r, from, to }) => r.labels[field] >= from && r.labels[field] <= to,
    ).length,
    width: round(mean(supported.map(({ from, to }) => to - from))),
    score80: round(mean(supported.map(loss))),
    likelyHours: withHours.length
      ? {
          covered: withHours.filter(({ r, likelyHours }) =>
            likelyHours.some(
              ({ from, to }) => r.labels[field] >= from && r.labels[field] < to,
            ),
          ).length,
          width: round(
            mean(
              withHours.map(({ likelyHours }) =>
                likelyHours.reduce((sum, { from, to }) => sum + to - from, 0),
              ),
            ),
          ),
        }
      : null,
    point: accuracy(
      both.map(({ r, median }) => Math.abs(median - r.labels[field])),
    ),
    baselinePoint: accuracy(
      both.map(({ r }) => Math.abs(r.baseline[field] - r.labels[field])),
    ),
  };
}

function evaluate(input, includePastTargets) {
  const replay = timingReplay(
    input,
    undefined,
    [9, 12, 15, 18, 20, 21, 23, 25],
    { useCallOpening: true, includePastTargets },
  );
  const eligible = replay.rows.filter(
    (r) =>
      !r.horizon &&
      r.originType === "fixed" &&
      eligibleBeforePrep(condition(r)),
  );
  return Object.fromEntries(
    fields.map((field) => {
      const rows = eligible
        .filter((r) => r.labels[field] != null)
        .map((r) => {
          const history = r.past.map(([d, start, signup]) => [
            d,
            { start, signup },
          ]);
          const distributions = Object.fromEntries(
            Object.entries(candidates).map(([n, cfg]) => [
              n,
              timingDistribution(history, condition(r), field, cfg),
            ]),
          );
          return { ...r, distributions };
        });
      return [
        field,
        Object.fromEntries(
          Object.entries(bands).map(([band, matches]) => {
            const cohort = rows.filter(matches);
            const tune = firstPerDay(
              cohort.filter(
                (r) =>
                  r.at >= modern &&
                  r.at < cut &&
                  r.observedAt != null &&
                  r.observedAt <= cut,
              ),
            );
            const evaluation = firstPerDay(cohort.filter((r) => r.at >= cut));
            const offsets = residualBounds(tune, field);
            const variants = [
              ...Object.keys(candidates),
              "fixedHour",
              "residual",
            ];
            const results = (rows) =>
              Object.fromEntries(
                variants.map((name) => [
                  name,
                  report(rows, field, name, offsets),
                ]),
              );
            const commonRows = (rows) =>
              rows.filter(
                (r) =>
                  r.baseline[field] != null &&
                  Object.values(r.distributions).every(Boolean),
              );
            return [
              band,
              {
                offsets,
                tune: results(tune),
                evaluation: results(evaluation),
                tuneCommon: results(commonRows(tune)),
                evaluationCommon: results(commonRows(evaluation)),
              },
            ];
          }),
        ),
      ];
    }),
  );
}

try {
  const [path, flag] = process.argv.slice(2);
  const input = JSON.parse(readFileSync(path, "utf8"));
  console.log(
    JSON.stringify(evaluate(input, flag === "--include-past"), null, 2),
  );
} catch {
  console.error(
    "node scripts/backtest-prep-distribution.js private/history.json [--include-past]",
  );
  process.exitCode = 1;
}
