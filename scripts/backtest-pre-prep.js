import { readFileSync } from "node:fs";
import { prePrepEligible, predictPrePrep } from "./pre-prep-timing.js";
import { improvesTiming, timingAccuracy } from "./timing-accuracy.js";

const base = { halfLife: 35, weekday: 2, width: 0, minimum: 2, mix: 1 };
const options = {
  floor: { ...base, floor: true },
  empirical: base,
  empiricalRecent: { ...base, halfLife: 14 },
  empiricalBlend: { ...base, mix: 0.5 },
  kernel30: { ...base, width: 30 },
  kernel60: { ...base, width: 60 },
  kernelBlend: { ...base, width: 60, mix: 0.5 },
  kernelStable: { ...base, width: 60, mix: 0.5, minimum: 5 },
  windowLoss: { ...base, windowLoss: true },
  windowLossBlend: { ...base, windowLoss: true, mix: 0.5 },
};
const fields = ["start", "signup"];
const dateNum = (iso) => Date.parse(iso) / 86_400_000;
const freezeMs = (day) => day * 86_400_000 - 10_800_000;
const hourGroup = (minute) =>
  minute < 720
    ? "morning"
    : minute < 1080
      ? "afternoon"
      : minute < 1260
        ? "earlyNight"
        : "lateNight";
const stageNames = ["morning", "afternoon", "earlyNight", "lateNight"];
const cutoffs = [
  "2025-05-01",
  "2026-01-01",
  "2026-07-01",
  "2026-10-01",
  "2026-11-01",
  "2026-12-01",
  "2026-12-21",
];
const firstPerDay = (rows) => {
  const seen = new Set();
  return rows.filter((row) => {
    if (row.baseline == null || seen.has(row.day)) return false;
    seen.add(row.day);
    return true;
  });
};
const [input] = process.argv.slice(2);
if (!input)
  throw Error("node scripts/backtest-pre-prep.js PRIVATE_TIMING_REPLAY.json");
const data = JSON.parse(readFileSync(input, "utf8"));
if (!data.useCallOpening)
  throw Error("Replay must be generated with timing-replay.js --pre-prep");
const summary = {};
for (const field of fields) {
  const eligible = [];
  for (const row of data.rows) {
    if (
      row.horizon ||
      row.originType !== "fixed" ||
      row.labels[field] == null ||
      row.time >= row.labels[field]
    )
      continue;
    const context = {
      ...row,
      status: row.state === "unannounced" ? "unknown" : "known",
      day: row.targetDay,
      minute: row.time,
    };
    if (!prePrepEligible(context)) continue;
    const history = row.past.map(([day, start, signup]) => [
      day,
      { start, signup },
    ]);
    const predictions = Object.fromEntries(
      Object.entries(options).map(([name, option]) => [
        name,
        predictPrePrep(history, context, row.baseline, { [field]: option })[
          field
        ]?.minute ?? null,
      ]),
    );
    eligible.push({
      day: row.targetDay,
      observedAt: row.observedAt,
      stage: hourGroup(row.time),
      baseline: row.baseline[field],
      actual: row.labels[field],
      evidence: row.evidence[field],
      operation: row.evidence.open === "operation",
      predictions,
    });
  }
  const report = (rows, model) => {
    const comparable = rows.filter((r) => r.baseline != null);
    const changed = comparable.filter(
      (r) =>
        r.predictions[model] != null && r.predictions[model] !== r.baseline,
    );
    const err = comparable.map((r) =>
      Math.abs((r.predictions[model] ?? r.baseline) - r.actual),
    );
    return {
      n: comparable.length,
      days: new Set(comparable.map((r) => r.day)).size,
      addedCoverage: rows.filter(
        (r) => r.baseline == null && r.predictions[model] != null,
      ).length,
      baseline: timingAccuracy(
        comparable.map((r) => Math.abs(r.baseline - r.actual)),
      ),
      candidate: timingAccuracy(err),
      changed: changed.length,
      maxRegression: err.length
        ? Math.max(
            ...err.map(
              (d, i) =>
                d - Math.abs(comparable[i].baseline - comparable[i].actual),
            ),
          )
        : null,
    };
  };
  const choose = (past) => {
    const sample = firstPerDay(past);
    if (sample.length < 12) return "baseline";
    const variants = Object.keys(options)
      .map((name) => [name, report(sample, name)])
      .filter(
        ([, m]) => m.changed >= 5 && improvesTiming(m.candidate, m.baseline),
      )
      .sort(
        ([, a], [, b]) =>
          a.candidate.mae - b.candidate.mae ||
          b.candidate.within30 - a.candidate.within30,
      );
    return variants[0]?.[0] ?? "baseline";
  };
  const split = dateNum("2026-10-01");
  const all = [...Object.keys(options), "policy"];
  const byStage = {};
  for (const stage of [...stageNames, "all"]) {
    const rows = eligible.filter((r) => stage === "all" || r.stage === stage);
    const tune = rows.filter(
      (r) =>
        r.day < split &&
        r.observedAt != null &&
        r.observedAt <= freezeMs(split),
    );
    const reused = rows
      .filter((r) => r.day >= split)
      .map((r) => {
        const stageTune = tune.filter((q) => q.stage === r.stage);
        return {
          ...r,
          predictions: {
            ...r.predictions,
            policy: r.predictions[choose(stageTune)] ?? null,
          },
        };
      });
    const folds = {};
    for (let i = 1; i < cutoffs.length; i++) {
      const first = dateNum(cutoffs[i - 1]);
      const end = dateNum(cutoffs[i]);
      const previous = rows.filter(
        (r) =>
          r.day < first &&
          r.observedAt != null &&
          r.observedAt <= freezeMs(first),
      );
      const sample = rows.filter((r) => r.day >= first && r.day < end);
      const selected = Object.fromEntries(
        stageNames.map((key) => [
          key,
          choose(previous.filter((r) => r.stage === key)),
        ]),
      );
      const staged = sample.map((r) => ({
        ...r,
        predictions: {
          ...r.predictions,
          policy: r.predictions[selected[r.stage]] ?? null,
        },
      }));
      folds[cutoffs[i - 1]] = {
        selected,
        ...report(staged, "policy"),
        options: Object.fromEntries(
          Object.keys(options).map((name) => [name, report(sample, name)]),
        ),
      };
    }
    byStage[stage] = {
      chosenBeforeReuse: Object.fromEntries(
        stageNames.map((key) => [
          key,
          choose(tune.filter((r) => r.stage === key)),
        ]),
      ),
      eligible: rows.length,
      tune: Object.fromEntries(
        Object.keys(options).map((name) => [name, report(tune, name)]),
      ),
      reused: Object.fromEntries(
        all.map((name) => [name, report(reused, name)]),
      ),
      reusedFirstPerDay: Object.fromEntries(
        all.map((name) => [name, report(firstPerDay(reused), name)]),
      ),
      reusedOperation: Object.fromEntries(
        all.map((name) => [
          name,
          report(
            reused.filter((r) => r.operation),
            name,
          ),
        ]),
      ),
      reusedExplicit: Object.fromEntries(
        all.map((name) => [
          name,
          report(
            reused.filter(
              (r) => r.evidence === "announcement" || r.evidence === "manual",
            ),
            name,
          ),
        ]),
      ),
      folds,
    };
  }
  summary[field] = byStage;
}
console.log(JSON.stringify(summary, null, 2));
