import { readFileSync } from "node:fs";
import { predictQuietTiming, quietTimingEligible } from "./quiet-timing.js";

const fields = ["start", "signup"];
const base = {
  halfLife: 35,
  weekdayWeight: 2,
  width: 60,
  minSurviving: 2,
  mix: 1,
};
const candidates = {
  km: { ...base, mode: "km" },
  km_recent: { ...base, mode: "km", halfLife: 21 },
  kde: { ...base, mode: "kde", width: 45 },
  hazard60: { ...base, mode: "hazard" },
  hazard30: { ...base, mode: "hazard", width: 30 },
  hazard60_blend: { ...base, mode: "hazard", mix: 0.5 },
  hazard60_min4: { ...base, mode: "hazard", minSurviving: 4 },
};
const defaults = [
  "2025-06-01",
  "2026-01-01",
  "2026-07-01",
  "2026-10-01",
  "2026-11-01",
  "2026-12-01",
  "2026-12-21",
];
const dayNumber = (iso) => Date.parse(iso) / 86_400_000;
const stats = (errors) => {
  const n = errors.length;
  const sorted = [...errors].sort((a, b) => a - b);
  return n
    ? {
        mae: errors.reduce((sum, value) => sum + value, 0) / n,
        p90: sorted[Math.ceil(n * 0.9) - 1],
      }
    : null;
};
function bootstrap(entries, delta) {
  const byDay = new Map();
  for (const [i, { targetDay }] of entries.entries()) {
    const day = byDay.get(targetDay) ?? { sum: 0, n: 0 };
    day.sum += delta[i];
    day.n++;
    byDay.set(targetDay, day);
  }
  const days = [...byDay.values()];
  if (days.length < 8) return null;
  let seed = 37;
  const values = Array.from({ length: 1200 }, () => {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < days.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const { sum: change, n } =
        days[Math.floor((seed / 2 ** 32) * days.length)];
      sum += change;
      count += n;
    }
    return sum / count;
  }).sort((a, b) => a - b);
  return [values[30], values[1169]];
}
const [input, ...bounds] = process.argv.slice(2);
if (!input)
  throw Error(
    "node scripts/backtest-quiet-timing.js PRIVATE_REPLAY.json [FOLD_DATES...]",
  );
const boundaries = bounds.length ? bounds : defaults;
const data = JSON.parse(readFileSync(input, "utf8"));
const groups = Object.fromEntries(fields.map((field) => [field, {}]));
for (const field of fields) {
  const rows = [];
  for (const r of data.rows) {
    if (
      r.horizon ||
      r.originType !== "fixed" ||
      r.labels[field] == null ||
      r.baseline[field] == null
    )
      continue;
    const context = {
      ...r,
      day: r.targetDay,
      minute: r.time,
      wantsSignup: r.wantsSignup ?? true,
      status: r.state === "unannounced" ? "unknown" : "observed",
    };
    if (!quietTimingEligible(context)) continue;
    const history = r.past.map(([day, start, signup]) => [
      day,
      { start, signup },
    ]);
    const predictions = Object.fromEntries(
      Object.entries(candidates).map(([name, option]) => [
        name,
        predictQuietTiming(history, context, r.baseline, { [field]: option })[
          field
        ]?.minute ?? null,
      ]),
    );
    rows.push({ ...r, predictions });
  }
  const subsets = {};
  for (let i = 1; i < boundaries.length; i++)
    subsets[boundaries[i - 1]] = rows.filter(
      (r) =>
        r.targetDay >= dayNumber(boundaries[i - 1]) &&
        r.targetDay < dayNumber(boundaries[i]),
    );
  subsets.tune = rows.filter((r) => r.targetDay < dayNumber("2026-10-01"));
  subsets.reused = rows.filter((r) => r.targetDay >= dayNumber("2026-10-01"));
  subsets.reusedOperationalEvidence = subsets.reused.filter(
    (r) => r.evidence.open === "operation",
  );
  subsets.reusedNoShopPost = subsets.reused.filter(
    (r) => r.sameDayShopPost === false,
  );
  subsets.reusedPublication = subsets.reused.filter(
    (r) => r.evidence[field] === "publication",
  );
  subsets.reusedExplicitTime = subsets.reused.filter(
    (r) => r.evidence[field] === "announcement",
  );
  for (const [name, entries] of Object.entries(subsets)) {
    const original = entries.map((r) =>
      Math.abs(r.baseline[field] - r.labels[field]),
    );
    groups[field][name] = {
      n: entries.length,
      days: new Set(entries.map((r) => r.targetDay)).size,
      v2: stats(original),
      candidates: Object.fromEntries(
        Object.keys(candidates).map((model) => {
          const errors = entries.map((r) =>
            Math.abs(
              (r.predictions[model] ?? r.baseline[field]) - r.labels[field],
            ),
          );
          const changed = entries.filter(
            (r) =>
              r.predictions[model] != null &&
              r.predictions[model] !== r.baseline[field],
          );
          return [
            model,
            {
              ...stats(errors),
              changed: changed.length,
              maeDeltaCI95: bootstrap(
                entries,
                errors.map((error, i) => error - original[i]),
              ),
              maxRegression: errors.length
                ? Math.max(...errors.map((err, i) => err - original[i]))
                : null,
            },
          ];
        }),
      ),
    };
  }
}
console.log(JSON.stringify(groups, null, 2));
