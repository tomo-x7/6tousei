import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { forecast, isPrepCandidate } from "../apps/worker/src/forecast.js";
import { menuTypes } from "../apps/worker/src/timing-model.js";
import { timingCandidate, tuning } from "../apps/worker/src/tuning.js";
import { buildForecastData, serviceDate } from "./forecast-data.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SHOPS = ["menya6tousei", "oyobidashi6star"];
const fields = ["start", "signup", "menu"];
const cohorts = [
  "today",
  "beforeAnnouncement",
  "afterAnnouncement",
  "afterPrep",
  "nextSixDays",
];
const midnight = (date) => Date.parse(date + "T00:00:00+09:00");
const session = (minute) =>
  minute == null ? null : minute >= tuning.eveningHour * 60 ? "night" : "day";
const dish = (name) => name.normalize("NFKC").replace(/\s/g, "");
const guessedMenu = (menu) =>
  menu.replace(/^候補：/, "").replace(/（過去\d+回）$/, "");
const common = {
  maxAge: tuning.historyDays,
  halfLife: 35,
  weekdayWeight: 2,
  clockScale: 100,
  otherSessionWeight: 0.2,
  minAnalogs: 2,
  minSamples: 2,
  minSurviving: 2,
  analogMix: 1,
};
const menu = {
  maxAge: tuning.historyDays,
  halfLife: 35,
  weekdayWeight: 2,
  minSamples: 3,
};
const variants = {
  legacy: null,
  empirical: { time: common, menu },
  clockConditioned: { time: { ...common, clock: true }, menu },
  blended: { time: { ...common, clock: true, analogMix: 0.75 }, menu },
  adaptive: {
    time: {
      ...common,
      clock: true,
      analogMix: 0.75,
      halfLife: 14,
      otherSessionWeight: 0.4,
    },
    menu: { ...menu, halfLife: 14 },
  },
  conditionedSession: {
    time: { ...common, clock: true, analogMix: 0.75, sessionByClock: true },
    menu,
  },
  recentSession: {
    time: {
      ...common,
      clock: true,
      analogMix: 0.75,
      sessionByClock: true,
      halfLife: 21,
      weekdayWeight: 1.5,
    },
    menu: { ...menu, halfLife: 21, weekdayWeight: 1.5 },
  },
};

function evaluated(field, base, actual, elapsed) {
  if (
    base.status === "closed" ||
    base.status === "ended" ||
    !actual.open ||
    (actual.start != null && actual.start <= elapsed)
  )
    return false;
  if (
    base.start != null &&
    !base.estimatedStart &&
    actual.start != null &&
    base.start >= tuning.eveningHour * 60 !==
      actual.start >= tuning.eveningHour * 60
  )
    return false;
  if (field === "start")
    return actual.start != null && (base.start == null || base.estimatedStart);
  if (field === "signup")
    return (
      actual.signup != null &&
      actual.signup > elapsed &&
      base.signupStatus === "unknown" &&
      (base.signup == null || base.estimatedSignup)
    );
  return actual.menu && (!base.menu || base.menu.startsWith("候補："));
}

function disagreement(field, result, expected) {
  if (field !== "menu")
    return result[field] == null ? null : Math.abs(result[field] - expected);
  const clean = guessedMenu(result.menu);
  const groups = menuTypes(clean);
  if (!groups.length) return null;
  return Number(!menuTypes(expected).includes(groups[0]));
}

function summarize(field, values) {
  if (!values.length) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const round = (value) => Math.round(value * 100) / 100;
  return field === "menu"
    ? { hit: round(100 * (1 - mean)) }
    : {
        mae: round(mean),
        p90: [...values].sort((a, b) => a - b)[
          Math.ceil(values.length * 0.9) - 1
        ],
      };
}

const visibleAt = (post) => Math.max(post.ms, post.firstSeenAt ?? post.ms);
const hintsAt = (post) => Math.max(visibleAt(post), post.analyzedAt ?? post.ms);

export function backtestTiming(
  input,
  {
    phase = "tune",
    splitDate,
    labels,
    models = phase === "tune"
      ? variants
      : { legacy: null, selected: timingCandidate },
  } = {},
) {
  const lastPost = input.reduce(
    (latest, p) => Math.max(latest, Date.parse(p.createdAt)),
    0,
  );
  const { posts, days } = buildForecastData(input, {
    labels,
    now: new Date(lastPost),
  });
  const cutoff = splitDate ?? days[Math.floor(days.length * 0.85)]?.date;
  const freezeAt = midnight(cutoff) + tuning.rolloverHour * HOUR;
  if (!Number.isFinite(freezeAt) || serviceDate(freezeAt) !== cutoff)
    throw Error("評価の分割日を YYYY-MM-DD 形式で指定してください");
  const targets = new Map(
    days
      .filter((d) =>
        phase === "tune"
          ? d.date < cutoff && d.observedAt != null && d.observedAt <= freezeAt
          : d.date >= cutoff,
      )
      .map((d) => [d.date, d]),
  );
  const snapshots = new Map();
  const add = (ms, kind) => {
    if (phase === "holdout" && ms < freezeAt) return;
    const entry = snapshots.get(ms) ?? new Set();
    entry.add(kind);
    snapshots.set(ms, entry);
  };
  for (const date of targets.keys()) {
    const at = midnight(date);
    for (const hour of [12, 18, 21]) add(at + hour * HOUR, "today");
    for (let offset = 1; offset <= 6; offset++)
      add(at - offset * DAY + 12 * HOUR, "future");
  }
  const prepDays = new Map();
  for (const post of posts) {
    const date = serviceDate(post.ms);
    const firstVisible = visibleAt(post);
    const prepAt = isPrepCandidate(post.text)
      ? firstVisible
      : post.hints?.preparing === true
        ? hintsAt(post)
        : null;
    if (
      !targets.has(date) ||
      post.account !== SHOPS[0] ||
      prepAt == null ||
      prepAt < midnight(date) + 12 * HOUR ||
      serviceDate(prepAt) !== date ||
      (post.hints?.preparing === false && hintsAt(post) <= prepAt)
    )
      continue;
    prepDays.set(date, Math.min(prepAt, prepDays.get(date) ?? prepAt));
  }
  for (const prepAt of prepDays.values()) add(prepAt, "afterPrep");

  const stats = Object.fromEntries(
    cohorts.map((cohort) => [
      cohort,
      Object.fromEntries(
        [...fields, "legacyExactMenu"].map((field) => [field, []]),
      ),
    ]),
  );
  const feeds = SHOPS.map((account) =>
    posts.filter((p) => p.account === account),
  );
  for (const [ms, kinds] of [...snapshots].sort(([a], [b]) => a - b)) {
    const visible = feeds.flatMap((feed, idx) =>
      feed
        .filter((p) => visibleAt(p) <= ms)
        .slice(idx === 0 ? -260 : -90)
        .map((p) =>
          p.hints && hintsAt(p) > ms ? { ...p, hints: undefined } : p,
        ),
    );
    const now = new Date(ms);
    const results = Object.fromEntries(
      Object.entries(models).map(([name, timingModel]) => [
        name,
        forecast(visible, now, { timingModel }),
      ]),
    );
    for (const [i, base] of results.legacy.entries()) {
      if (
        (i === 0 && !kinds.has("today") && !kinds.has("afterPrep")) ||
        (i > 0 && !kinds.has("future"))
      )
        continue;
      const actual = targets.get(base.date);
      if (!actual) continue;
      const subsets = [];
      if (i > 0) subsets.push("nextSixDays");
      if (i === 0 && kinds.has("afterPrep")) subsets.push("afterPrep");
      if (i === 0 && kinds.has("today")) {
        subsets.push(
          "today",
          base.status === "open" ? "afterAnnouncement" : "beforeAnnouncement",
        );
      }
      for (const field of fields) {
        if (
          !evaluated(field, base, actual, (ms - midnight(base.date)) / 60_000)
        )
          continue;
        if (field === "menu") {
          const exact = base.menu
            ? Number(
                !actual.menu
                  .split("・")
                  .map(dish)
                  .includes(dish(guessedMenu(base.menu))),
              )
            : null;
          for (const cohort of subsets)
            stats[cohort].legacyExactMenu.push(exact);
          if (!menuTypes(actual.menu).length) continue;
        }
        const scores = Object.fromEntries(
          Object.entries(results).map(([name, result]) => [
            name,
            disagreement(field, result[i], actual[field]),
          ]),
        );
        const row = { date: actual.date, scores };
        if (field === "start") {
          row.source = actual.openEvidence;
          row.session = session(actual.start);
          row.predictedSessions = Object.fromEntries(
            Object.entries(results).map(([name, result]) => [
              name,
              session(result[i].start),
            ]),
          );
        }
        for (const cohort of subsets) stats[cohort][field].push(row);
      }
    }
  }
  const names = Object.keys(models);
  const summary = {};
  for (const cohort of cohorts) {
    const exact = stats[cohort].legacyExactMenu;
    const observed = exact.filter((value) => value != null);
    summary[cohort] = {
      legacyExactMenu: {
        eligible: exact.length,
        n: observed.length,
        ...summarize("menu", observed),
      },
    };
    for (const field of fields) {
      const rows = stats[cohort][field];
      const metrics = {
        eligible: rows.length,
        days: new Set(rows.map((r) => r.date)).size,
      };
      for (const name of names) {
        const scored = rows
          .map((r) => r.scores[name])
          .filter((value) => value != null);
        const paired = rows.filter(
          ({ scores }) => scores[name] != null && scores.legacy != null,
        );
        metrics[name] = { n: scored.length, ...summarize(field, scored) };
        if (name !== "legacy")
          metrics[name].paired = {
            n: paired.length,
            legacy: summarize(
              field,
              paired.map((r) => r.scores.legacy),
            ),
            candidate: summarize(
              field,
              paired.map((r) => r.scores[name]),
            ),
          };
        if (name === "legacy" || field !== "start") continue;
        const pairedSummary = (subset) => ({
          n: subset.length,
          legacy: summarize(
            field,
            subset.map((r) => r.scores.legacy),
          ),
          candidate: summarize(
            field,
            subset.map((r) => r.scores[name]),
          ),
        });
        metrics[name].paired.operationEvidence = pairedSummary(
          paired.filter((r) => r.source === "operation"),
        );
        metrics[name].paired.sameSession = pairedSummary(
          paired.filter(
            (r) =>
              r.predictedSessions.legacy === r.session &&
              r.predictedSessions[name] === r.session,
          ),
        );
        metrics[name].paired.wrongSession = {
          legacy: paired.filter((r) => r.predictedSessions.legacy !== r.session)
            .length,
          candidate: paired.filter(
            (r) => r.predictedSessions[name] !== r.session,
          ).length,
        };
        metrics[name].paired.errorsAtLeastTenHours = {
          legacy: paired.filter((r) => r.scores.legacy >= 600).length,
          candidate: paired.filter((r) => r.scores[name] >= 600).length,
        };
      }
      summary[cohort][field] = metrics;
    }
  }
  return { phase, cutoff, targetDays: targets.size, summary };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [input, phase = "tune", splitDate, labelFile] = process.argv.slice(2);
  if (!input || !["tune", "holdout"].includes(phase)) {
    console.error(
      "node scripts/backtest-timing.js HISTORY.json [tune|holdout] [YYYY-MM-DD] [LABELS.json]",
    );
    process.exitCode = 1;
  } else {
    const read = (path) => JSON.parse(readFileSync(path, "utf8"));
    const report = backtestTiming(read(input), {
      phase,
      splitDate,
      labels: labelFile ? read(labelFile) : undefined,
    });
    console.log(JSON.stringify(report, null, 2));
  }
}
