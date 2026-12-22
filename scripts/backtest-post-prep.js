import { readFileSync } from "node:fs";
import { timingReplay } from "./timing-replay.js";
import { prepCandidates, prepTiming } from "./prep-timing-candidates.js";
import { improvesTiming, timingAccuracy } from "./timing-accuracy.js";

const foldAt = (date) => Date.parse(date + "T06:00:00+09:00");
const limits = [0, 10, 20, 30, 45, 60];
const fields = ["start", "signup"];
const quantile = (errors, q) => {
  if (!errors.length) return null;
  return [...errors].sort((a, b) => a - b)[Math.ceil(q * errors.length) - 1];
};
const average = (values) => values.reduce((a, b) => a + b, 0) / values.length;
const number = (n) => Number(n.toFixed(3));

function dayInterval(rows) {
  const groups = new Map();
  for (const r of rows) {
    const group = groups.get(r.day) ?? [];
    group.push(r.next - r.base);
    groups.set(r.day, group);
  }
  const days = [...groups.values()].map(average);
  if (!days.length) return null;
  let seed = 48031;
  const sample = Array.from({ length: 1500 }, () => {
    let sum = 0;
    for (const _ of days) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      sum += days[Math.floor((seed / 4294967296) * days.length)];
    }
    return sum / days.length;
  });
  return [number(quantile(sample, 0.025)), number(quantile(sample, 0.975))];
}

function score(rows, key, options) {
  const eligible = rows.filter(
    (r) => r.labels[key] != null && r.baseline[key] != null,
  );
  const errors = eligible.map((r) => {
    const current = {
      day: r.targetDay,
      minute: r.time,
      prep: r.prep,
      open: r.open,
      wantsSignup: r.wantsSignup,
      hasCalls: r.hasCalls ?? r.hasA,
      afterMorning: r.afterMorning,
    };
    const prediction =
      options && prepTiming(r.past, current, r.baseline, options, [key])[key];
    const observed = r.labels[key];
    const forecast = prediction?.minute ?? r.baseline[key];
    return {
      day: r.targetDay,
      base: Math.abs(r.baseline[key] - observed),
      next: Math.abs(forecast - observed),
      changed: forecast !== r.baseline[key],
    };
  });
  if (!errors.length) return { n: 0, days: 0 };
  const values = errors.map((r) => r.next);
  return {
    n: values.length,
    days: new Set(errors.map((r) => r.day)).size,
    changed: errors.filter((r) => r.changed).length,
    ...timingAccuracy(values),
    pairedDayDelta95: dayInterval(errors),
  };
}

function forField(rows, key, split) {
  const bySplit = (a, b) =>
    rows.filter((r) => r.at >= foldAt(a) && r.at < foldAt(b));
  const tune = rows.filter(
    (r) =>
      r.at < foldAt(split) &&
      r.observedAt != null &&
      r.observedAt <= foldAt(split),
  );
  const later = rows.filter((r) => r.at >= foldAt(split));
  const common = { baseline: null, ...prepCandidates };
  const onlyFirst = (rows) =>
    firstPerDay(
      rows.filter(
        (row) => row.labels[key] != null && row.baseline[key] != null,
      ),
    );
  const tuneFirst = onlyFirst(tune);
  const baseline = score(tuneFirst, key, null);
  const rank = Object.entries(common).map(([name, model]) => [
    name,
    score(tuneFirst, key, model),
  ]);
  const selected =
    rank
      .filter(([, metrics]) => improvesTiming(metrics, baseline))
      .sort(
        ([, a], [, b]) => a.mae - b.mae || b.within30 - a.within30,
      )[0]?.[0] ?? "baseline";
  const metrics = (group) =>
    Object.fromEntries(
      Object.entries(common).map(([name, model]) => [
        name,
        score(group, key, model),
      ]),
    );
  return {
    selectedBeforeSplit: selected,
    tune: metrics(tune),
    tuneFirstPerDay: Object.fromEntries(rank),
    evaluation: metrics(later),
    immediateEvaluation: metrics(onlyFirst(later)),
    evaluationExplicit: metrics(
      later.filter((r) => r.evidence[key] !== "publication"),
    ),
    byMonth: Object.fromEntries(
      [
        ["2026-10-01", "2026-11-01"],
        ["2026-11-01", "2026-12-01"],
        ["2026-12-01", "2027-01-01"],
      ].map(([a, b]) => [
        a,
        {
          baseline: score(bySplit(a, b), key, null),
          selected: score(bySplit(a, b), key, common[selected]),
          firstPerDay: {
            baseline: score(onlyFirst(bySplit(a, b)), key, null),
            selected: score(onlyFirst(bySplit(a, b)), key, common[selected]),
          },
        },
      ]),
    ),
  };
}

function firstPerDay(rows) {
  const days = new Map();
  for (const row of rows)
    if (!days.has(row.targetDay)) days.set(row.targetDay, row);
  return [...days.values()];
}

function openingWindow(rows, split) {
  const cutoff = foldAt(split);
  const late = rows.filter(
    (r) =>
      r.prepByRules &&
      r.prep >= 17 * 60 &&
      r.labels.start != null &&
      r.baseline.start != null &&
      r.open == null,
  );
  const train = firstPerDay(
    late.filter(
      (r) => r.at < cutoff && r.observedAt != null && r.observedAt <= cutoff,
    ),
  );
  const errors = train.map((r) => r.labels.start - r.baseline.start);
  const lower = quantile(errors, 0.1);
  const upper = quantile(errors, 0.9);
  if (lower == null || upper == null) return null;
  const after = late.filter((r) => r.at >= cutoff);
  const report = (set) => ({
    n: set.length,
    days: new Set(set.map((r) => r.targetDay)).size,
    hits: set.filter((r) => {
      const error = r.labels.start - r.baseline.start;
      return error >= lower && error <= upper;
    }).length,
    mae: set.length
      ? number(
          average(set.map((r) => Math.abs(r.baseline.start - r.labels.start))),
        )
      : null,
  });
  return {
    trainingDays: train.length,
    offsets: [lower, upper],
    firstAfterPrep: report(firstPerDay(after)),
    allAfterPrep: report(after),
    withLaterA: report(
      firstPerDay(
        after.filter(
          (r) =>
            r.evidence.referenceFirstA != null &&
            r.time < r.evidence.referenceFirstA,
        ),
      ),
    ),
  };
}

try {
  const [input, split = "2026-10-01"] = process.argv.slice(2);
  if (!input || !Number.isFinite(foldAt(split))) throw Error("input");
  const full = timingReplay(
    JSON.parse(readFileSync(input, "utf8")),
    undefined,
    [],
    {
      useCallOpening: true,
      prepOffsets: limits,
    },
  );
  const rows = full.rows.filter(
    (r) =>
      r.horizon === 0 &&
      r.prep != null &&
      !r.afterMorning &&
      !(r.hasCalls ?? r.hasA),
  );
  console.log(
    JSON.stringify(
      {
        ...Object.fromEntries(
          fields.map((key) => [key, forField(rows, key, split)]),
        ),
        eveningPrep: Object.fromEntries(
          fields.map((key) => [
            key,
            forField(
              rows.filter((r) => r.prep >= 17 * 60),
              key,
              split,
            ),
          ]),
        ),
        eveningEarlyUpdates: Object.fromEntries(
          fields.map((key) => [
            key,
            forField(
              rows.filter((r) => r.prep >= 17 * 60 && r.time - r.prep <= 10),
              key,
              split,
            ),
          ]),
        ),
        openingWindow: openingWindow(rows, split),
      },
      null,
      2,
    ),
  );
} catch {
  console.error(
    "node scripts/backtest-post-prep.js private/history.json [評価開始日]",
  );
  process.exitCode = 1;
}
