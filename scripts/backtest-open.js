import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { forecast, outcomes } from "../apps/worker/src/forecast.js";
import {
  evidenceHours,
  openSignal,
  openFeatures,
  openOffset,
  sigmoid,
  predictOpen,
} from "../apps/worker/src/open-model.js";
import { buildForecastData } from "./forecast-data.js";
import { todayOpenModel } from "../apps/worker/src/tuning.js";

const dayMs = 86400000;
const hourMs = 3600000;
const candidates = [
  { family: "pooled", penalty: 0 },
  { family: "rolling", penalty: 0 },
  ...["calendar", "updates"].flatMap((family) =>
    [0.01, 0.04, 0.12].map((penalty) => ({ family, penalty })),
  ),
  ...["activity", "adaptive"].flatMap((family) =>
    [0.002, 0.01, 0.04].map((penalty) => ({ family, penalty })),
  ),
  ...[1, 4, 12].flatMap((penalty) =>
    ["rolling", "shrink"].map((future) => ({
      family: "events",
      penalty,
      future,
    })),
  ),
];
const nameOf = ({ family, penalty, future }) =>
  [family, penalty, future].filter((item) => item != null).join("-");
const dateAt = (ms) => new Date(ms + 3 * hourMs).toISOString().slice(0, 10);
const localMidnight = (date) => Date.parse(date + "T00:00:00+09:00");
const round = (value) => Number(value.toFixed(5));

function recentRegime(posts, at) {
  const date = dateAt(at);
  const activity = new Set();
  const earliest = [at, at];
  let activitySources = 0;
  for (const post of posts) {
    const day = dateAt(post.ms);
    const source = Number(post.account === "oyobidashi6star");
    earliest[source] = Math.min(earliest[source], post.ms);
    activity.add(day);
    if (day === date) activitySources |= 1 << source;
  }
  const coveredAfter = dateAt(Math.max(...earliest));
  const confirmed = new Map(
    outcomes(posts, new Date(at)).map((r) => [r.date, r.open]),
  );
  let busy = 0.5;
  const midnight = localMidnight(date);
  for (let age = 28; age > 0; age--) {
    const past = dateAt(midnight - age * dayMs + 6 * hourMs);
    busy = 0.5 + 0.86 * (busy - 0.5);
    const open =
      confirmed.get(past) ??
      (past > coveredAfter && !activity.has(past) ? false : null);
    if (open == null) continue;
    const high = busy * (open ? 0.82 : 0.18);
    const low = (1 - busy) * (open ? 0.34 : 0.66);
    busy = high / (high + low);
  }
  return {
    activitySources,
    regimePrior: 0.34 + 0.48 * (0.5 + 0.86 * (busy - 0.5)),
  };
}

// Replay the same per-account caps as the dashboard. The attachment lacks ingestion
// timestamps; when a private export includes them, honor both ingestion and analysis.
function snapshots(
  posts,
  byDate,
  from,
  to,
  hours = evidenceHours,
  includeRegime = false,
) {
  const rows = [];
  const feeds = ["menya6tousei", "oyobidashi6star"].map((account) =>
    posts.filter((p) => p.account === account).sort((a, b) => b.ms - a.ms),
  );
  for (
    let midnight = localMidnight(from);
    midnight <= localMidnight(to);
    midnight += dayMs
  ) {
    for (const hour of hours) {
      const at = midnight + hour * hourMs;
      const visible = feeds.flatMap((feed, i) =>
        feed
          .filter((p) => p.ms <= at && (p.firstSeenAt ?? p.ms) <= at)
          .slice(0, i ? 90 : 260)
          .map((p) => (p.analyzedAt > at ? { ...p, hints: undefined } : p)),
      );
      const contexts = new Map();
      const days = forecast(visible, new Date(at), {
        onOpenFeatures: (date, context, status) =>
          contexts.set(date, { context, status }),
      });
      for (const [horizon, day] of days.entries()) {
        if (horizon && hour !== 12) continue;
        const label = byDate.get(day.date);
        const state = contexts.get(day.date);
        if (
          !label ||
          label.open == null ||
          !state ||
          day.date < from ||
          day.date > to
        )
          continue;
        rows.push({
          date: day.date,
          at,
          hour,
          horizon,
          observedAt: label.observedAt,
          openingLabel: label.start,
          y: Number(label.open),
          source: label.openEvidence,
          context:
            includeRegime && !horizon && state.context
              ? { ...state.context, ...recentRegime(visible, at) }
              : state.context,
          baseline: day.score == null ? null : day.score / 100,
        });
      }
    }
  }
  return rows;
}

function fit(rows, options) {
  const { family, penalty, future } = options;
  if (family === "rolling") return { family, coefficients: [] };
  if (family === "events") {
    const evidence = evidenceHours.map((hour) => {
      const sameHour = rows.filter((r) => !r.horizon && r.hour === hour);
      const yes = sameHour.filter((r) => r.y);
      const no = sameHour.filter((r) => !r.y);
      return Object.fromEntries(
        ["prep", "activity", "quiet"].map((signal) => {
          const conditional = (group) =>
            (group.filter((r) => r.context && openSignal(r.context) === signal)
              .length +
              penalty) /
            (group.length + 4 * penalty);
          return [signal, round(Math.log(conditional(yes) / conditional(no)))];
        }),
      );
    });
    return { family, future, evidence };
  }
  const examples = rows
    .filter((r) => r.context)
    .map((r) => [
      openFeatures(r.context, family),
      r.y,
      openOffset(r.context, family),
    ]);
  const count = examples.length;
  if (!count) throw Error("学習用のラベルがありません");
  const yes = examples.filter(([, y]) => y).length;
  const coefficients = Array(examples[0][0].length).fill(0);
  if (family !== "adaptive")
    coefficients[0] = Math.log((yes + 0.5) / (count - yes + 0.5));
  for (let iteration = 0; iteration < 500; iteration++) {
    const gradient = coefficients.map((b, i) =>
      i || family === "adaptive" ? penalty * b : 0,
    );
    for (const [x, y, offset] of examples) {
      const error =
        sigmoid(x.reduce((sum, v, i) => sum + v * coefficients[i], offset)) - y;
      for (const [i, v] of x.entries()) gradient[i] += (error * v) / count;
    }
    coefficients.forEach((b, i) => {
      coefficients[i] = b - 0.9 * gradient[i];
    });
  }
  return { family, coefficients: coefficients.map(round) };
}

const score = (row, model) =>
  model && row.context
    ? Math.min(
        99,
        Math.max(1, Math.round(100 * predictOpen(row.context, model))),
      ) / 100
    : row.baseline;

export function openingReplay(
  input,
  { from, to, excluded = [], labels = [], hours, includeRegime },
) {
  const data = buildForecastData(input, {
    labels,
    noPostCoverage: { from, to, excluded },
  });
  return snapshots(
    data.posts,
    new Map(data.days.map((day) => [day.date, day])),
    from,
    to,
    hours,
    includeRegime,
  ).map((row) => ({
    ...row,
    current: row.horizon === 0 ? score(row, todayOpenModel) : row.baseline,
  }));
}

function metrics(rows, model) {
  const estimates = rows.map((r) => [r.y, score(r, model), r.baseline]);
  const answered = estimates.filter(([, predicted]) => predicted != null);
  const common = answered.filter(([, , baseline]) => baseline != null);
  const averageLoss = (values, column) =>
    values.length
      ? round(
          values.reduce((sum, v) => sum + (v[0] - v[column]) ** 2, 0) /
            values.length,
        )
      : null;
  return {
    eligible: rows.length,
    days: new Set(rows.map((r) => r.date)).size,
    open: rows.filter((r) => r.y).length,
    n: answered.length,
    brier: averageLoss(answered, 1),
    common: {
      n: common.length,
      brier: averageLoss(common, 1),
      baseline: averageLoss(common, 2),
    },
  };
}

function summary(rows, model) {
  const unannounced = rows.filter((r) => r.context);
  return {
    before: metrics(unannounced, model),
    after: metrics(
      rows.filter((r) => !r.context),
      model,
    ),
    afterPrep: metrics(
      unannounced.filter((r) => r.context.prepAge != null),
      model,
    ),
    byHorizon: Array.from({ length: 7 }, (_, h) =>
      metrics(
        unannounced.filter((r) => r.horizon === h),
        model,
      ),
    ),
    todayByHour: Object.fromEntries(
      evidenceHours.map((hour) => [
        hour,
        metrics(
          unannounced.filter((r) => !r.horizon && r.hour === hour),
          model,
        ),
      ]),
    ),
    confirmedOnly: metrics(
      unannounced.filter((r) => r.source !== "no-post"),
      model,
    ),
    todayConfirmedOnly: metrics(
      unannounced.filter((r) => !r.horizon && r.source !== "no-post"),
      model,
    ),
  };
}

function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: "string" },
      to: { type: "string" },
      validation: { type: "string" },
      holdout: { type: "string" },
      model: { type: "string" },
      labels: { type: "string" },
      exclude: { type: "string", multiple: true },
    },
  });
  const [input] = positionals;
  const { from, to, validation, holdout } = values;
  if (
    positionals.length !== 1 ||
    ![from, validation, holdout, to].every((d) =>
      /^\d{4}-\d\d-\d\d$/.test(d ?? ""),
    ) ||
    !(from < validation && validation < holdout && holdout <= to)
  )
    throw Error(
      "node scripts/backtest-open.js private/history.json --from YYYY-MM-DD --to YYYY-MM-DD --validation YYYY-MM-DD --holdout YYYY-MM-DD [--model NAME]",
    );

  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const data = buildForecastData(read(input), {
    labels: values.labels ? read(values.labels) : [],
    noPostCoverage: { from, to, excluded: values.exclude ?? [] },
  });
  const byDate = new Map(data.days.map((d) => [d.date, d]));
  const snapshotsThrough = values.model
    ? to
    : dateAt(localMidnight(holdout) - dayMs / 2);
  const rows = snapshots(data.posts, byDate, from, snapshotsThrough);
  // Each scored forecast must be issued after the fit cutoff, including day +6.
  // Each training outcome must have been available before that cutoff.
  const training = (date) => {
    const cutoff = localMidnight(date) + 6 * hourMs;
    return rows.filter(
      (r) =>
        r.date < date &&
        r.at < cutoff &&
        Number.isFinite(r.observedAt) &&
        r.observedAt <= cutoff,
    );
  };
  const scoring = (first, last) =>
    rows.filter(
      (r) => r.date < last && r.at >= localMidnight(first) + 6 * hourMs,
    );
  if (!values.model) {
    const trainingRows = training(validation);
    const validationRows = scoring(validation, holdout);
    const comparison = Object.fromEntries(
      candidates.map((options) => [
        nameOf(options),
        summary(validationRows, fit(trainingRows, options)),
      ]),
    );
    return {
      from,
      validation,
      holdout,
      to,
      trainingDays: new Set(trainingRows.map((r) => r.date)).size,
      baseline: summary(validationRows),
      comparison,
    };
  }
  const selected = candidates.find(
    (options) => nameOf(options) === values.model,
  );
  if (!selected) throw Error("候補モデル名を確認してください");
  const trainingRows = training(holdout);
  const evaluationRows = scoring(holdout, "9999-12-31");
  const model = fit(trainingRows, selected);
  return {
    from,
    validation,
    holdout,
    to,
    selected: values.model,
    trainingDays: new Set(trainingRows.map((r) => r.date)).size,
    baseline: summary(evaluationRows),
    model,
    evaluation: summary(evaluationRows, model),
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    console.log(JSON.stringify(run(), null, 2));
  } catch (err) {
    console.error(
      err instanceof SyntaxError ? "JSON形式を確認してください" : err.message,
    );
    process.exitCode = 1;
  }
}
