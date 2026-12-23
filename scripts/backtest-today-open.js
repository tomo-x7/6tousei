import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { openingReplay } from "./backtest-open.js";
import {
  evidenceHours,
  openSignal,
  predictOpen,
} from "../apps/worker/src/open-model.js";
import { todayOpenModel } from "../apps/worker/src/tuning.js";

const replayHours = [6, 9, 12, 15, 18, 19, 20, 21, 22, 23, 24, 25, 27];
const baselineDate = "2026-10-01";
const foldBoundary = (date) => Date.parse(date + "T06:00:00+09:00");
const fixed = (n) => Number(n.toFixed(5));
const standard = ["prep", "activity", "quiet"];
const bySource = ["prep", "source1", "source2", "source3", "quiet"];
const sourceSignal = (context) => {
  const signal = openSignal(context);
  return signal === "activity" ? "source" + context.activitySources : signal;
};

function estimate(context, model) {
  const base = predictOpen(context, model);
  const { regime } = model;
  const signal = openSignal(context);
  if (
    !regime ||
    context.minute < regime.after ||
    (regime.signal && regime.signal !== signal)
  )
    return base;
  const source = sourceSignal(context);
  const evidence =
    regime.bySource && signal === "activity"
      ? regime.evidence.map((entry) => ({ ...entry, activity: entry[source] }))
      : regime.evidence;
  const alternate = predictOpen(
    { ...context, observedRate: context.regimePrior },
    { family: model.family, evidence },
  );
  return base + regime.weight * (alternate - base);
}

function fitEvidence(rows, { smooth, splitSource }) {
  const signals = splitSource ? bySource : standard;
  const state = splitSource ? sourceSignal : openSignal;
  return evidenceHours.map((hour) => {
    const bands = [0, 1].map((y) =>
      rows.filter((r) => r.y === y && Math.abs(r.hour - hour) <= smooth),
    );
    return Object.fromEntries(
      signals.map((signal) => {
        const likelihood = bands.map(
          (band) =>
            (1 +
              band.filter((r) => r.context && state(r.context) === signal)
                .length) /
            (signals.length + 1 + band.length),
        );
        return [signal, fixed(Math.log(likelihood[1] / likelihood[0]))];
      }),
    );
  });
}

function fits(rows, useFrozenReference) {
  const base = useFrozenReference
    ? todayOpenModel
    : {
        family: todayOpenModel.family,
        evidence: fitEvidence(rows, { smooth: 0 }),
      };
  const smooth = fitEvidence(rows, { smooth: 3 });
  const sources = fitEvidence(rows, { smooth: 3, splitSource: true });
  const candidate = (
    after,
    weight,
    signal,
    evidence = smooth,
    bySource = false,
  ) => ({
    ...base,
    regime: { after: after * 60, weight, signal, evidence, bySource },
  });
  return {
    v2: base,
    refitted: { ...base, evidence: fitEvidence(rows, { smooth: 0 }) },
    regime: candidate(6, 1),
    regimeHalf: candidate(6, 0.5),
    sourceRegime: candidate(6, 1, undefined, sources, true),
    quiet18: candidate(18, 1, "quiet"),
    quiet18Half: candidate(18, 0.5, "quiet"),
    quiet21Half: candidate(21, 0.5, "quiet"),
  };
}

function pairedInterval(days) {
  let seed = 837;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  const sim = Array.from({ length: 1500 }, () => {
    let sum = 0;
    for (const _ of days) sum += days[Math.floor(random() * days.length)];
    return sum / days.length;
  }).sort((a, b) => a - b);
  return [sim[37], sim[1462]].map(fixed);
}

function measures(rows, { bootstrap = true } = {}) {
  if (!rows.length) return null;
  const models = Object.fromEntries(
    Object.keys(rows[0].p).map((name) => {
      const byDay = new Map();
      let sum = 0;
      for (const r of rows) {
        const d = byDay.get(r.date) ?? [];
        const loss = (r.y - r.p[name]) ** 2;
        d.push(loss - (r.y - r.p.v2) ** 2);
        byDay.set(r.date, d);
        sum += loss;
      }
      const dayDeltas = [...byDay.values()].map(
        (d) => d.reduce((total, x) => total + x, 0) / d.length,
      );
      return [
        name,
        {
          brier: fixed(sum / rows.length),
          ...(bootstrap && { dailyDelta95: pairedInterval(dayDeltas) }),
        },
      ];
    }),
  );
  return {
    n: rows.length,
    dates: new Set(rows.map((r) => r.date)).size,
    models,
  };
}

function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: "string", default: "2026-06-06" },
      to: { type: "string", default: "2026-12-20" },
      folds: {
        type: "string",
        default:
          "2026-07-06,2026-08-01,2026-09-01,2026-10-01,2026-10-29,2026-11-26,2026-12-21",
      },
      evaluate: { type: "string", default: baselineDate },
      exclude: { type: "string", multiple: true },
      labels: { type: "string" },
    },
  });
  const [input] = positionals;
  const edges = values.folds.split(",");
  if (
    positionals.length !== 1 ||
    edges.length < 2 ||
    ![values.from, values.to, ...edges].every((date) =>
      Number.isFinite(foldBoundary(date)),
    ) ||
    edges.some((d, i) => i > 0 && d <= edges[i - 1]) ||
    !edges.slice(0, -1).includes(values.evaluate) ||
    !(
      values.from < edges[0] &&
      edges.at(-2) <= values.to &&
      values.to < edges.at(-1)
    )
  )
    throw Error(
      "node scripts/backtest-today-open.js private/history.json [--exclude YYYY-MM-DD]",
    );

  const load = (path) => JSON.parse(readFileSync(path, "utf8"));
  const rows = openingReplay(load(input), {
    from: values.from,
    to: values.to,
    excluded: values.exclude ?? [],
    labels: values.labels ? load(values.labels) : [],
    hours: replayHours,
    includeRegime: true,
  }).filter((r) => !r.horizon);

  const results = edges.slice(0, -1).flatMap((from, i) => {
    const cutoff = foldBoundary(from);
    const preceding = rows.filter(
      (r) =>
        r.date < from &&
        r.at < cutoff &&
        Number.isFinite(r.observedAt) &&
        r.observedAt <= cutoff,
    );
    const models = fits(preceding, from >= baselineDate);
    return rows
      .filter((r) => r.context && r.date >= from && r.date < edges[i + 1])
      .map((r) => ({
        ...r,
        fold: from,
        p: Object.fromEntries(
          Object.entries(models).map(([name, model]) => [
            name,
            Math.max(
              1,
              Math.min(99, Math.round(100 * estimate(r.context, model))),
            ) / 100,
          ]),
        ),
      }));
  });
  const tune = results.filter((r) => r.fold < values.evaluate);
  const evaluation = results.filter((r) => r.fold >= values.evaluate);
  const eras = Object.fromEntries(
    edges.slice(0, -1).map((start) => [
      start,
      measures(
        results.filter((r) => r.fold === start),
        { bootstrap: false },
      ),
    ]),
  );
  return {
    tune: measures(tune),
    evaluation: measures(evaluation),
    quiet18Tune: measures(
      tune.filter((r) => r.hour >= 18 && openSignal(r.context) === "quiet"),
    ),
    quiet18Evaluation: measures(
      evaluation.filter(
        (r) => r.hour >= 18 && openSignal(r.context) === "quiet",
      ),
    ),
    confirmedEvaluation: measures(
      evaluation.filter((r) => r.source !== "no-post"),
    ),
    byFold: eras,
  };
}
try {
  console.log(JSON.stringify(run(), null, 2));
} catch {
  console.error(
    "履歴の再現に失敗しました。入力形式と収録期間を確認してください。",
  );
  process.exitCode = 1;
}
