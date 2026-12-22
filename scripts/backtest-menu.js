import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { forecast, outcomes } from "../apps/worker/src/forecast.js";
import { menuTypes } from "../apps/worker/src/timing-model.js";
import { timingCandidate, tuning } from "../apps/worker/src/tuning.js";
import { buildForecastData, serviceDate } from "./forecast-data.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const shop = "menya6tousei";
const accounts = [shop, "oyobidashi6star"];
const midnight = (date) => Date.parse(date + "T00:00:00+09:00");
const ordinal = (date) => Math.floor(Date.parse(date) / DAY);
const normalize = (text) =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
const exactNames = (menu) => [
  ...new Set(menu.split("・").map(normalize).filter(Boolean)),
];
const guessed = (menu) =>
  menu.replace(/^候補：/, "").replace(/（過去\d+回）$/, "");
const available = (post) => Math.max(post.ms, post.firstSeenAt ?? post.ms);
const configs = {
  frequency: [14, 35, 90],
  neighbors: [8, 16, 32],
  naiveBayes: [0.5, 2, 8],
  tree: [2, 3, 4],
  textBayes: [0.1, 0.35, 0.7],
};

function textTokens(posts) {
  const tokens = new Set();
  for (const post of posts.slice(-3)) {
    const text = normalize(post.text)
      .replace(
        /https?:\/\/[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu,
        "",
      )
      .replace(/[\p{P}\p{S}\p{N}]+/gu, "");
    const chars = Array.from(text.slice(0, 300));
    for (let i = 1; i < chars.length; i++) {
      const hash =
        (chars[i - 1].codePointAt(0) * 65599 + chars[i].codePointAt(0)) >>> 0;
      tokens.add(16 + (hash % 512));
    }
  }
  return [...tokens].sort((a, b) => a - b).slice(0, 160);
}

function targetsAt(posts, days) {
  const targets = new Map();
  for (const day of days) {
    const base = midnight(day.date);
    for (const hour of [12, 18, 21]) {
      const at = base + hour * HOUR;
      if (!targets.has(at)) targets.set(at, []);
      targets.get(at).push({ day, horizon: 0, hour });
    }
    for (let horizon = 1; horizon <= 6; horizon++) {
      const at = base - horizon * DAY + 12 * HOUR;
      if (!targets.has(at)) targets.set(at, []);
      targets.get(at).push({ day, horizon, hour: 12 });
    }
  }
  const feeds = accounts.map((account) =>
    posts.filter((p) => p.account === account),
  );
  const rows = [];
  for (const [at, candidates] of [...targets].sort(([a], [b]) => a - b)) {
    const visible = feeds.flatMap((feed, index) =>
      feed
        .filter((p) => available(p) <= at)
        .slice(index ? -90 : -260)
        .map((p) =>
          p.hints && p.analyzedAt > at ? { ...p, hints: undefined } : p,
        ),
    );
    const legacy = forecast(visible, new Date(at));
    const taxonomy = forecast(visible, new Date(at), {
      timingModel: { menu: timingCandidate.menu },
    });
    const today = serviceDate(at);
    const shopPosts = visible.filter(
      (p) => p.account === shop && serviceDate(p.ms) === today,
    );
    const tokens = textTokens(shopPosts);
    const prep = legacy[0].reason?.includes("準備") ? 1 : 0;
    const capped = outcomes(visible, new Date(at))
      .filter((d) => d.date < today && d.open && d.menu)
      .map(menuLabel);
    for (const { day, horizon, hour } of candidates) {
      const base = legacy[horizon];
      if (
        base.status === "ended" ||
        base.status === "closed" ||
        (base.menu && !base.menu.startsWith("候補："))
      )
        continue;
      const known = base.status === "open" ? 1 : 0;
      const features = [
        new Date(day.date).getUTCDay(),
        horizon === 0 ? 0 : horizon <= 3 ? 1 : 2,
        hour === 12 ? 0 : hour === 18 ? 1 : 2,
        known,
        Math.floor((Number(day.date.slice(5, 7)) - 1) / 3),
        shopPosts.length === 0 ? 0 : shopPosts.length === 1 ? 1 : 2,
        prep,
      ];
      rows.push({
        at,
        originDate: today,
        date: day.date,
        horizon,
        known,
        features,
        tokens,
        categories: menuTypes(day.menu),
        exact: exactNames(day.menu),
        capped,
        legacy: guessed(base.menu),
        taxonomy: guessed(taxonomy[horizon].menu),
      });
    }
  }
  return rows;
}

function normalizeDistribution(scores) {
  const total = Array.from(scores.values()).reduce(
    (sum, value) => sum + value,
    0,
  );
  return new Map([...scores].map(([key, value]) => [key, value / total]));
}

function votes(samples, key, weight) {
  const scores = new Map();
  for (const sample of samples) {
    const labels = sample[key];
    const amount = weight(sample) / labels.length;
    for (const label of labels)
      scores.set(label, (scores.get(label) ?? 0) + amount);
  }
  return normalizeDistribution(scores);
}

const rowCounts = (rows) => {
  const count = new Map();
  for (const row of rows) count.set(row.date, (count.get(row.date) ?? 0) + 1);
  return count;
};

function fitFrequency(days, halfLife, key) {
  return (row) =>
    votes(
      days,
      key,
      (sample) =>
        2 ** (-(ordinal(row.originDate) - ordinal(sample.date)) / halfLife) *
        (row.features[0] === sample.weekday ? 1.5 : 1),
    );
}

function fitNeighbors(days, count) {
  return (row) => {
    const age = ordinal(row.originDate);
    const [weekday, , , , season] = row.features;
    const nearest = days
      .map((sample) => ({
        sample,
        distance:
          (age - ordinal(sample.date)) / 45 +
          Number(weekday !== sample.weekday) +
          0.5 * Number(season !== sample.season),
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, count);
    return votes(
      nearest.map(({ sample, distance }) => ({ ...sample, distance })),
      "categories",
      (sample) => Math.exp(-sample.distance / 2),
    );
  };
}

function categoricalTokens(row) {
  return row.features.map((value, index) => 1024 + index * 8 + value);
}

function fitBayes(rows, alpha, textWeight) {
  const counts = rowCounts(rows);
  const labels = new Map();
  let total = 0;
  for (const row of rows) {
    const weight = 1 / (counts.get(row.date) * row.categories.length);
    for (const category of row.categories) {
      const model = labels.get(category) ?? { count: 0, features: new Map() };
      model.count += weight;
      total += weight;
      for (const feature of categoricalTokens(row).concat(
        textWeight ? row.tokens : [],
      )) {
        model.features.set(
          feature,
          (model.features.get(feature) ?? 0) + weight,
        );
      }
      labels.set(category, model);
    }
  }
  return (row) => {
    const features = categoricalTokens(row);
    const scores = new Map();
    let maximum = -Infinity;
    for (const [label, model] of labels) {
      const logRate = (token) =>
        Math.log(
          ((model.features.get(token) ?? 0) + alpha) /
            (model.count + 2 * alpha),
        );
      let score = Math.log(
        (model.count + alpha) / (total + labels.size * alpha),
      );
      score += features.reduce((sum, token) => sum + logRate(token), 0);
      if (textWeight && row.tokens.length)
        score +=
          (textWeight *
            row.tokens.reduce((sum, token) => sum + logRate(token), 0)) /
          Math.sqrt(row.tokens.length);
      scores.set(label, score);
      maximum = Math.max(maximum, score);
    }
    return normalizeDistribution(
      new Map(
        [...scores].map(([key, score]) => [key, Math.exp(score - maximum)]),
      ),
    );
  };
}

function fitTree(rows, maxDepth) {
  const counts = rowCounts(rows);
  const weight = (row) => 1 / counts.get(row.date);
  const distribution = (rs) => votes(rs, "categories", weight);
  const impurity = (rs) => {
    const probs = distribution(rs);
    return (
      rs.reduce((sum, row) => sum + weight(row), 0) *
      (1 - [...probs.values()].reduce((sum, p) => sum + p * p, 0))
    );
  };
  function grow(rs, depth) {
    const leaf = distribution(rs);
    if (!depth || rs.length < 20 || leaf.size < 2) return () => leaf;
    let best;
    let bestCost = impurity(rs);
    for (let col = 0; col < rs[0].features.length; col++) {
      for (const value of new Set(rs.map((r) => r.features[col]))) {
        const left = rs.filter((r) => r.features[col] === value);
        const right = rs.filter((r) => r.features[col] !== value);
        if (
          new Set(left.map((r) => r.date)).size < 6 ||
          new Set(right.map((r) => r.date)).size < 6
        )
          continue;
        const cost = impurity(left) + impurity(right);
        if (cost >= bestCost) continue;
        bestCost = cost;
        best = { col, value, left, right };
      }
    }
    if (!best) return () => leaf;
    const left = grow(best.left, depth - 1);
    const right = grow(best.right, depth - 1);
    return (row) =>
      row.features[best.col] === best.value ? left(row) : right(row);
  }
  return grow(rows, maxDepth);
}

function fit(name, option, rows, days) {
  if (name === "frequency") return fitFrequency(days, option, "categories");
  if (name === "neighbors") return fitNeighbors(days, option);
  if (name === "naiveBayes") return fitBayes(rows, option, 0);
  if (name === "tree") return fitTree(rows, option);
  return fitBayes(rows, 1, option);
}

function top(distribution) {
  return [...distribution].sort((a, b) => b[1] - a[1]).map(([label]) => label);
}

function ensemble(models, row) {
  return votes(
    models.map((model) => ({ labels: top(model(row)).slice(0, 3) })),
    "labels",
    () => 1,
  );
}

function select(name, training, trainingDays, validation) {
  let best;
  for (const value of configs[name]) {
    const model = fit(name, value, training, trainingDays);
    const loss = validation.reduce(
      (sum, row) => sum + Number(!row.categories.includes(top(model(row))[0])),
      0,
    );
    if (!best || loss < best.loss) best = { value, loss };
  }
  return best;
}

function selectRolling(validation, history) {
  return configs.frequency
    .map((value) => ({
      value,
      loss: validation.reduce(
        (sum, row) =>
          sum +
          Number(
            !row.categories.includes(
              top(fitFrequency(history(row), value, "categories")(row))[0],
            ),
          ),
        0,
      ),
    }))
    .reduce((best, value) => (value.loss < best.loss ? value : best));
}

function previousMonth(date, shift) {
  const month = new Date(date + "T00:00Z");
  month.setUTCMonth(month.getUTCMonth() + shift);
  return month.toISOString().slice(0, 10);
}

function menuLabel(day) {
  return {
    date: day.date,
    weekday: new Date(day.date).getUTCDay(),
    season: Math.floor((Number(day.date.slice(5, 7)) - 1) / 3),
    categories: menuTypes(day.menu),
    exact: exactNames(day.menu),
  };
}

function labelView(posts, all, at, ingestion) {
  const days = ingestion
    ? buildForecastData(
        posts.filter((p) => available(p) <= at),
        { now: new Date(at) },
      ).days
    : all;
  return days
    .filter((d) => d.open && d.menu && d.observedAt <= at)
    .map(menuLabel);
}

function trainingRows(rows, days, at) {
  const byDate = new Map(days.map((day) => [day.date, day.categories]));
  return rows
    .filter((row) => row.at < at && byDate.get(row.date)?.length)
    .map((row) => ({ ...row, categories: byDate.get(row.date) }));
}

function inWindow(rows, first, last) {
  return rows.filter(
    (row) => row.originDate >= first && row.date >= first && row.date < last,
  );
}

function summarize(rows, names) {
  const exact = {},
    category = {};
  const pct = (hits, n) => (n ? Number(((100 * hits) / n).toFixed(2)) : null);
  for (const name of names) {
    const eligible = rows.filter((r) => r.categories.length);
    const responded = eligible.filter((r) => r.category[name]?.length);
    category[name] = {
      n: responded.length,
      top1: pct(
        responded.filter((r) => r.categories.includes(r.category[name][0]))
          .length,
        responded.length,
      ),
      top3: pct(
        responded.filter((r) =>
          r.category[name].slice(0, 3).some((c) => r.categories.includes(c)),
        ).length,
        responded.length,
      ),
      allTop1: pct(
        responded.filter((r) => r.categories.includes(r.category[name][0]))
          .length,
        eligible.length,
      ),
    };
    const answered = rows.filter((r) => r.exactPredictions[name]);
    if (answered.length)
      exact[name] = {
        n: answered.length,
        hit: pct(
          answered.filter((r) => r.exact.includes(r.exactPredictions[name]))
            .length,
          answered.length,
        ),
        allHit: pct(
          answered.filter((r) => r.exact.includes(r.exactPredictions[name]))
            .length,
          rows.length,
        ),
      };
  }
  return {
    n: rows.length,
    days: new Set(rows.map((r) => r.date)).size,
    categoryEligible: rows.filter((r) => r.categories.length).length,
    exactSeen: rows.filter((r) => r.exactSeen).length,
    categorySeen: rows.filter((r) => r.categorySeen).length,
    category,
    exact,
  };
}

function pairedByDate(rows, candidate, common = false) {
  const groups = new Map();
  for (const row of rows) {
    if (
      !row.categories.length ||
      (common &&
        (!row.category.taxonomy.length || !row.category[candidate].length))
    )
      continue;
    const base = Number(row.categories.includes(row.category.taxonomy[0]));
    const next = Number(row.categories.includes(row.category[candidate][0]));
    const current = groups.get(row.date) ?? [0, 0];
    current[0] += next - base;
    current[1]++;
    groups.set(row.date, current);
  }
  const values = [...groups.values()];
  if (!values.length) return null;
  const aggregate = (sample) =>
    (100 * sample.reduce((sum, [diff]) => sum + diff, 0)) /
    sample.reduce((sum, [, count]) => sum + count, 0);
  let seed = 19088743;
  const draws = Array.from({ length: 2000 }, () =>
    aggregate(
      values.map(() => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return values[Math.floor((values.length * seed) / 2 ** 32)];
      }),
    ),
  ).sort((a, b) => a - b);
  return {
    days: values.length,
    n: values.reduce((sum, [, count]) => sum + count, 0),
    differencePctPoints: Number(aggregate(values).toFixed(2)),
    interval95: [draws[49], draws[1949]].map((point) =>
      Number(point.toFixed(2)),
    ),
  };
}

export function backtestMenu(
  input,
  { from = "2026-03-01", to = "2027-01-01", onFold } = {},
) {
  for (const value of [from, to]) {
    if (!/^\d{4}-\d\d-01$/.test(value) || !Number.isFinite(midnight(value)))
      throw Error("比較期間は YYYY-MM-01 形式で指定してください");
  }
  if (from >= to) throw Error("比較期間の順序を確認してください");
  const lastPost = input.reduce(
    (ms, post) => Math.max(ms, Date.parse(post.createdAt)),
    0,
  );
  const { posts, days, audit } = buildForecastData(input, {
    now: new Date(lastPost),
  });
  const ingestion = posts.some((p) => available(p) > p.ms);
  const rows = targetsAt(posts, days);
  const families = Object.keys(configs);
  const modelNames = [
    "legacy",
    "taxonomy",
    ...families,
    "rollingFrequency",
    "rollingCapped",
    "ensemble",
    "selected",
  ];
  const evaluated = [],
    folds = [];
  const liveLabels = new Map();
  const liveAt = (row) => {
    if (!liveLabels.has(row.at))
      liveLabels.set(row.at, labelView(posts, days, row.at, ingestion));
    return liveLabels.get(row.at);
  };
  for (let first = from; first < to; first = previousMonth(first, 1)) {
    const inner = previousMonth(first, -2);
    const innerCutoff = midnight(inner) + tuning.rolloverHour * HOUR;
    const outerCutoff = midnight(first) + tuning.rolloverHour * HOUR;
    const outerLabels = labelView(posts, days, outerCutoff, ingestion);
    const innerLabels = labelView(posts, days, innerCutoff, ingestion);
    const innerTrain = trainingRows(rows, innerLabels, innerCutoff);
    const outerTrain = trainingRows(rows, outerLabels, outerCutoff);
    const innerValidation = trainingRows(
      inWindow(rows, inner, first),
      outerLabels,
      outerCutoff,
    );
    const outerTest = inWindow(rows, first, previousMonth(first, 1)).filter(
      (row) => row.exact.length,
    );
    if (!innerTrain.length || !innerValidation.length || !outerTest.length)
      continue;
    const selected = Object.fromEntries(
      families.map((name) => [
        name,
        select(name, innerTrain, innerLabels, innerValidation),
      ]),
    );
    const choice = families.reduce((winner, name) =>
      selected[name].loss < selected[winner].loss ? name : winner,
    );
    const voteOptions = {
      rollingFrequency: selectRolling(innerValidation, liveAt),
      rollingCapped: selectRolling(innerValidation, (row) => row.capped),
    };
    const models = Object.fromEntries(
      families.map((name) => [
        name,
        fit(name, selected[name].value, outerTrain, outerLabels),
      ]),
    );
    const exact = fitFrequency(outerLabels, 35, "exact");
    const exactKnown = new Set(outerLabels.flatMap((d) => d.exact));
    const categoryKnown = new Set(outerLabels.flatMap((d) => d.categories));
    const predictions = outerTest.map((row) => {
      const category = Object.fromEntries(
        families.map((name) => [name, top(models[name](row))]),
      );
      category.ensemble = top(ensemble(Object.values(models), row));
      category.rollingFrequency = top(
        fitFrequency(
          liveAt(row),
          voteOptions.rollingFrequency.value,
          "categories",
        )(row),
      );
      category.rollingCapped = top(
        fitFrequency(
          row.capped,
          voteOptions.rollingCapped.value,
          "categories",
        )(row),
      );
      category.selected = category[choice];
      category.legacy = menuTypes(row.legacy).slice(0, 1);
      category.taxonomy = menuTypes(row.taxonomy).slice(0, 1);
      return {
        ...row,
        category,
        exactPredictions: {
          legacy: normalize(row.legacy),
          frequency: top(exact(row))[0],
        },
        exactSeen: row.exact.some((name) => exactKnown.has(name)),
        categorySeen: row.categories.some((name) => categoryKnown.has(name)),
      };
    });
    evaluated.push(...predictions);
    if (onFold) {
      const encode = ({
        date,
        features,
        tokens,
        categories,
        horizon,
        known,
      }) => ({ date, features, tokens, categories, horizon, known });
      onFold({
        first,
        training: innerTrain.map(encode),
        validation: innerValidation.map(encode),
        refit: outerTrain.map(encode),
        test: predictions
          .filter((r) => r.categories.length)
          .map((r) => ({
            ...encode(r),
            taxonomy: r.category.taxonomy[0] ?? null,
          })),
      });
    }
    folds.push({
      first,
      inner: {
        trainDays: innerLabels.length,
        validationRows: innerValidation.length,
        selected: { ...selected, ...voteOptions },
        choice,
      },
      trainDays: outerLabels.length,
      result: summarize(predictions, modelNames),
    });
  }
  const nameSupport = new Map();
  for (const { menu } of days)
    for (const name of exactNames(menu))
      nameSupport.set(name, (nameSupport.get(name) ?? 0) + 1);
  return {
    from,
    to,
    folds,
    labels: {
      classified: days.filter((d) => menuTypes(d.menu).length).length,
      rawMenu: audit.evidence.menu,
      multiCategoryDays: days.filter((d) => menuTypes(d.menu).length > 1)
        .length,
      distinctExact: nameSupport.size,
      singletonExact: [...nameSupport.values()].filter((count) => count === 1)
        .length,
      menusAtLengthLimit: days.filter((d) => d.menu.length === 90).length,
    },
    all: summarize(evaluated, modelNames),
    paired: Object.fromEntries(
      ["rollingFrequency", "rollingCapped"].map((name) => [
        name,
        {
          all: pairedByDate(evaluated, name),
          common: pairedByDate(evaluated, name, true),
          lastQuarter: pairedByDate(
            evaluated.filter((row) => row.date >= "2026-10-01"),
            name,
            true,
          ),
        },
      ]),
    ),
    lastQuarter: summarize(
      evaluated.filter((row) => row.date >= "2026-10-01"),
      modelNames,
    ),
    before: summarize(
      evaluated.filter((row) => !row.horizon && !row.known),
      modelNames,
    ),
    after: summarize(
      evaluated.filter((row) => !row.horizon && row.known),
      modelNames,
    ),
    horizons: Array.from({ length: 7 }, (_, h) =>
      summarize(
        evaluated.filter((row) => row.horizon === h),
        modelNames,
      ),
    ),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        from: { type: "string" },
        to: { type: "string" },
        features: { type: "string" },
      },
    });
    if (positionals.length !== 1)
      throw Error(
        "node scripts/backtest-menu.js private/history.json [--from YYYY-MM-01 --to YYYY-MM-01]",
      );
    const input = JSON.parse(readFileSync(positionals[0], "utf8"));
    const folds = [];
    const result = backtestMenu(input, {
      ...values,
      onFold: values.features ? (fold) => folds.push(fold) : null,
    });
    if (values.features)
      writeFileSync(values.features, JSON.stringify(folds), { mode: 0o600 });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "JSON 形式を確認してください"
        : error.message,
    );
    process.exitCode = 1;
  }
}
