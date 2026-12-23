import { readFileSync } from "node:fs";
import { prePrepEligible } from "./pre-prep-timing.js";
import {
  improvesTiming,
  minimizeTimingLoss,
  timingAccuracy,
} from "./timing-accuracy.js";

const dayMs = 86_400_000;
const serviceStart = (day) => day * dayMs - 10_800_000;
const dayOf = (date) => Date.parse(date) / dayMs;
const archiveDays = 420;
const cutoffs = [
  "2025-05-01",
  "2026-01-01",
  "2026-07-01",
  "2026-10-01",
  "2026-11-01",
  "2026-12-01",
  "2026-12-21",
];
const stages = ["morning", "afternoon", "earlyNight", "lateNight"];
const stage = (minute) =>
  stages[minute < 720 ? 0 : minute < 1080 ? 1 : minute < 1260 ? 2 : 3];
const session = (minute) => (minute < 1020 ? 0 : minute < 1260 ? 1 : 2);
const base = {
  age: 420,
  half: 60,
  weekday: 2,
  calendar: false,
  survival: 30,
  mix: 0,
};
const options = {
  archive: base,
  short: { ...base, age: 56, half: 21 },
  calendar: { ...base, calendar: true },
  calendarFast: { ...base, calendar: true, half: 28, weekday: 3 },
  calendarSoft: { ...base, calendar: true, survival: 60 },
  session: { ...base, session: true },
  sessionCalendar: { ...base, calendar: true, session: true },
  sessionCalendarFast: {
    ...base,
    calendar: true,
    session: true,
    half: 28,
    weekday: 3,
  },
  sessionSoft: { ...base, calendar: true, session: true, survival: 60 },
  sessionAnalogue: { ...base, calendar: true, session: true, analogue: true },
  sessionVote: { ...base, calendar: true, session: true, mix: 0.5 },
  adaptiveVote: {
    ...base,
    calendar: true,
    session: true,
    mix: 0.5,
    adaptive: true,
  },
};

function historyFor(row, outcomes, field) {
  const index = field === "start" ? 1 : 2;
  const combined = new Map();
  for (const value of outcomes) {
    const minute = value[field];
    const age = row.targetDay - value.day;
    if (
      age > 0 &&
      age <= archiveDays &&
      minute != null &&
      value.observedAt != null &&
      value.observedAt <= row.at
    ) {
      combined.set(value.day, {
        day: value.day,
        minute,
        observedAt: value.observedAt,
      });
    }
  }
  for (const past of row.past) {
    if (past[index] != null)
      combined.set(past[0], {
        day: past[0],
        minute: past[index],
        observedAt: combined.get(past[0])?.observedAt,
      });
  }
  const history = [...combined.values()].sort((a, b) => a.day - b.day);
  return history.map((point, i) => ({
    ...point,
    previous: history
      .slice(0, i)
      .findLast(
        (p) => p.observedAt != null && p.observedAt <= serviceStart(point.day),
      ),
  }));
}

function estimate(row, field, history, option) {
  const { targetDay, baseline, time } = row;
  const last = history.at(-1);
  const groups = [[], [], []];
  for (const point of history) {
    if (targetDay - point.day > option.age) continue;
    const delta = targetDay - point.day;
    const same = delta % 7 === 0;
    const season = Math.min(delta % 365, 365 - (delta % 365));
    const calendarWeight = option.calendar
      ? 0.55 + 0.45 / (1 + (season / 48) ** 2)
      : 1;
    const analogueWeight =
      option.analogue && last && point.previous
        ? 0.45 + 0.55 / (1 + ((point.previous.minute - last.minute) / 150) ** 2)
        : 1;
    const weight =
      2 ** (-delta / option.half) *
      (same ? option.weekday : 1) *
      calendarWeight *
      analogueWeight;
    groups[session(point.minute)].push({ minute: point.minute, weight, same });
  }
  const counts = groups.map((group) =>
    group.reduce((sum, p) => sum + p.weight, 0),
  );
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const weekdayWeight = groups.map((group) =>
    group.reduce((sum, p) => sum + (p.same ? p.weight : 0), 0),
  );
  const totalWeekdayWeight = weekdayWeight.reduce(
    (sum, weight) => sum + weight,
    0,
  );
  const points = [];
  let surviving = 0;
  for (const [i, group] of groups.entries()) {
    if (!group.length) continue;
    const mass = option.session
      ? (0.55 * counts[i]) / total +
        (0.45 * (weekdayWeight[i] + (2 * counts[i]) / total)) /
          (2 + totalWeekdayWeight)
      : counts[i] / total;
    for (const point of group) {
      if (point.minute >= time) surviving++;
      const likelihood = Math.max(
        0,
        Math.min(
          1,
          (point.minute - time + option.survival) / (2 * option.survival),
        ),
      );
      const minute = Math.max(time, point.minute);
      if (likelihood > 0)
        points.push({
          minute,
          weight: ((mass * point.weight) / counts[i]) * likelihood,
        });
    }
  }
  if (surviving < 3) return null;
  const pinned = baseline[field];
  if (option.mix && pinned != null) {
    const confidence = option.adaptive
      ? Math.max(0.15, Math.min(0.75, 2 / Math.sqrt(surviving)))
      : option.mix;
    points.push({
      minute: pinned,
      weight:
        (points.reduce((sum, p) => sum + p.weight, 0) * confidence) /
        (1 - confidence),
    });
  }
  const prediction = minimizeTimingLoss(points, {
    from: Math.ceil(time / 5) * 5,
    to: Math.min(1799, Math.max(...points.map((p) => p.minute)) + 5),
  });
  if (prediction == null) return null;
  if (
    field === "signup" &&
    baseline.start != null &&
    prediction > baseline.start
  )
    return null;
  if (
    field === "start" &&
    baseline.signup != null &&
    prediction < baseline.signup
  )
    return null;
  return prediction;
}

function score(rows, model) {
  const paired = rows.filter((r) => r.baseline != null);
  const error = paired.map((r) =>
    Math.abs((r.predictions[model] ?? r.baseline) - r.actual),
  );
  const original = paired.map((r) => Math.abs(r.baseline - r.actual));
  return {
    eligible: rows.length,
    paired: paired.length,
    days: new Set(paired.map((row) => row.day)).size,
    changed: paired.filter(
      (r) =>
        r.predictions[model] != null && r.predictions[model] !== r.baseline,
    ).length,
    addedCoverage: rows.filter(
      (r) => r.baseline == null && r.predictions[model] != null,
    ).length,
    baseline: timingAccuracy(original),
    candidate: timingAccuracy(error),
  };
}

function firstPerDay(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    if (row.baseline == null || seen.has(row.day)) return false;
    seen.add(row.day);
    return true;
  });
}

function choose(rows) {
  const first = firstPerDay(rows);
  if (first.length < 12) return "baseline";
  const best = Object.keys(options)
    .map((name) => [name, score(first, name)])
    .filter(
      ([, value]) =>
        value.changed >= 5 && improvesTiming(value.candidate, value.baseline),
    )
    .sort(
      ([, a], [, b]) =>
        a.candidate.mae - b.candidate.mae ||
        b.candidate.within30 - a.candidate.within30,
    );
  return best[0]?.[0] ?? "baseline";
}

const [input] = process.argv.slice(2);
if (!input)
  throw Error(
    "node scripts/backtest-pre-prep-mixtures.js PRIVATE_TIMING_REPLAY.json",
  );
const { useCallOpening, rows, outcomes } = JSON.parse(
  readFileSync(input, "utf8"),
);
if (!useCallOpening)
  throw Error("Generate the replay with timing-replay.js --pre-prep");
const report = {};
for (const field of ["start", "signup"]) {
  const eligible = [];
  for (const row of rows) {
    if (
      row.horizon ||
      row.originType !== "fixed" ||
      row.labels[field] == null ||
      row.time >= row.labels[field]
    )
      continue;
    if (
      !prePrepEligible({
        ...row,
        status: row.state === "unannounced" ? "unknown" : "known",
        minute: row.time,
      })
    )
      continue;
    const history = historyFor(row, outcomes, field);
    eligible.push({
      day: row.targetDay,
      stage: stage(row.time),
      observedAt: row.observedAt,
      baseline: row.baseline[field],
      actual: row.labels[field],
      evidence: row.evidence,
      predictions: Object.fromEntries(
        Object.entries(options).map(([name, option]) => [
          name,
          estimate(row, field, history, option),
        ]),
      ),
    });
  }
  const before = (row, day) =>
    row.day < day &&
    row.observedAt != null &&
    row.observedAt <= serviceStart(day);
  const period = (from, to) => {
    const prior = eligible.filter((row) => before(row, from));
    const selected = Object.fromEntries(
      stages.map((key) => [
        key,
        choose(prior.filter((row) => row.stage === key)),
      ]),
    );
    const scored = eligible
      .filter((row) => row.day >= from && row.day < to)
      .map((row) => ({
        ...row,
        predictions: {
          ...row.predictions,
          policy: row.predictions[selected[row.stage]] ?? null,
        },
      }));
    const metrics = (sample) =>
      Object.fromEntries(
        [...Object.keys(options), "policy"].map((name) => [
          name,
          {
            firstPerDay: score(firstPerDay(sample), name),
            all: score(sample, name),
          },
        ]),
      );
    return {
      selected,
      all: metrics(scored),
      byStage: Object.fromEntries(
        stages.map((key) => [
          key,
          metrics(scored.filter((r) => r.stage === key)),
        ]),
      ),
      operationalEvidence: metrics(
        scored.filter((r) => r.evidence.open === "operation"),
      ),
      explicitTime: metrics(
        scored.filter((r) =>
          ["announcement", "manual"].includes(r.evidence[field]),
        ),
      ),
    };
  };
  report[field] = {
    reused: period(dayOf("2026-10-01"), dayOf("2026-12-21")),
    folds: Object.fromEntries(
      cutoffs
        .slice(0, -1)
        .map((cutoff, i) => [
          cutoff,
          period(dayOf(cutoff), dayOf(cutoffs[i + 1])),
        ]),
    ),
  };
}
console.log(JSON.stringify(report, null, 2));
