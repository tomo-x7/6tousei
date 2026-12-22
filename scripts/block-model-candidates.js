// Offline model families for the block-call walk-forward benchmark.
export const mean = (values) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const dot = (weights, x) =>
  weights.reduce((sum, weight, i) => sum + weight * x[i], 0);
const decay = (distance, scale) => Math.exp(-Math.abs(distance) / scale);

export const quantile = (sorted, p) =>
  sorted[Math.ceil(sorted.length * p) - 1] ?? null;

function weightedQuantile(sorted, weights, p) {
  let target = weights.reduce((sum, value) => sum + value, 0) * p;
  const i = weights.findIndex((weight) => (target -= weight) <= 0);
  return sorted[i < 0 ? sorted.length - 1 : i].remaining;
}

export function paceStates(rates) {
  let ewma = 22;
  let kalman = 22;
  let variance = 9;
  let changePoint = 22;
  let fast = 0.5;
  let above = 0;
  let below = 0;
  for (const rate of rates) {
    const value = clamp(rate, 4, 65);
    ewma += 0.24 * (value - ewma);
    variance += 6;
    const gain = variance / (variance + 121);
    kalman += gain * (value - kalman);
    variance *= 1 - gain;

    const residual = value - changePoint;
    above = Math.max(0, above + residual - 4);
    below = Math.max(0, below - residual - 4);
    const shift = Math.max(above, below) > 34;
    changePoint += (shift ? 0.44 : 0.1) * residual;
    if (shift) above = below = 0;

    const mass = (center, width) =>
      Math.exp(-0.5 * ((value - center) / width) ** 2) / width;
    const priorFast = 0.12 + 0.76 * fast;
    const fastLikelihood = priorFast * mass(17, 9);
    fast = fastLikelihood / (fastLikelihood + (1 - priorFast) * mass(30, 12));
  }
  return { ewma, kalman, changePoint, fast };
}

// Forecast the unobserved waiting interval with a two-regime duration mixture.
export function hiddenRegime(row) {
  let fast = 0.12 + 0.76 * row.states.fast;
  const weights = [];
  let fastMass = 0;
  let slowMass = 0;
  const lower = Math.floor(row.age) + 1;
  const upper = Math.max(lower + 30, 80);
  for (let delay = lower; delay <= upper; delay++) {
    const a = (fast * Math.exp(-0.5 * ((delay - 17) / 9) ** 2)) / 9;
    const b = ((1 - fast) * Math.exp(-0.5 * ((delay - 30) / 12) ** 2)) / 12;
    fastMass += a;
    slowMass += b;
    weights.push(a + b);
  }
  const mass = fastMass + slowMass;
  if (!mass) return (row.horizon - 1) * 24;
  let half = mass / 2;
  const median = weights.findIndex((weight) => (half -= weight) <= 0);
  let remaining = lower + median - row.age;
  fast = fastMass / mass;
  for (let i = 1; i < row.horizon; i++) {
    fast = 0.12 + 0.76 * fast;
    remaining += 17 * fast + 30 * (1 - fast);
  }
  return remaining;
}

export function features(row) {
  const previous = row.tempo - 22;
  const elapsed = row.age / 30;
  const horizon = (row.horizon - 1) / 5;
  const block = row.block / 20;
  const weekday = ((row.day + 4) % 7) * ((2 * Math.PI) / 7);
  return [
    1,
    elapsed,
    horizon,
    block,
    (row.anchor - 1260) / 180,
    (row.first - 1260) / 180,
    clamp(previous / 14, -1.5, 1.5),
    clamp((row.recent - 22) / 14, -1.5, 1.5),
    (row.states.ewma - 22) / 14,
    Math.min(row.rates, 8) / 8,
    Math.sin(weekday),
    Math.cos(weekday),
    elapsed * horizon,
    elapsed ** 2,
    block ** 2,
    (previous / 14) * horizon,
  ];
}

function robustRegression(samples, epsilon) {
  const beta = [22, ...Array(features(samples[0]).length - 1).fill(0)];
  const points = samples.map((row) => [
    features(row),
    row.remaining / row.horizon,
  ]);
  for (let iteration = 0; iteration < 180; iteration++) {
    const gradient = beta.map((value, i) => (i ? 0.025 * value : 0));
    for (const [x, actual] of points) {
      const residual = dot(beta, x) - actual;
      const weight = clamp(residual, -epsilon, epsilon) / points.length;
      for (let i = 0; i < beta.length; i++) gradient[i] += x[i] * weight;
    }
    for (let i = 0; i < beta.length; i++) beta[i] -= 0.12 * gradient[i];
  }
  return (row) => dot(beta, features(row)) * row.horizon;
}

function squares(sum, squares, count) {
  return squares - (sum * sum) / count;
}

function splitBranch(x, y, indexes, columns, minLeaf) {
  let best;
  for (const column of columns) {
    const ordered = indexes.slice().sort((a, b) => x[a][column] - x[b][column]);
    let sum = 0;
    let sq = 0;
    let left = 0;
    let leftSq = 0;
    for (const i of ordered) {
      sum += y[i];
      sq += y[i] ** 2;
    }
    for (let i = 0; i < ordered.length - minLeaf; i++) {
      const current = ordered[i];
      const next = ordered[i + 1];
      left += y[current];
      leftSq += y[current] ** 2;
      if (i + 1 < minLeaf || x[current][column] === x[next][column]) continue;
      const error =
        squares(left, leftSq, i + 1) +
        squares(sum - left, sq - leftSq, ordered.length - i - 1);
      if (!best || error < best.error) {
        const threshold = (x[current][column] + x[next][column]) / 2;
        best = { column, threshold, error };
      }
    }
  }
  return best;
}

function regressionTree(x, y, indexes, columns, depth, minLeaf) {
  const split =
    depth && indexes.length >= minLeaf * 2
      ? splitBranch(x, y, indexes, columns(), minLeaf)
      : null;
  if (!split) {
    const targets = indexes.map((i) => y[i]).sort((a, b) => a - b);
    return { value: quantile(targets, 0.5) };
  }
  const lo = [];
  const hi = [];
  for (const i of indexes) {
    (x[i][split.column] <= split.threshold ? lo : hi).push(i);
  }
  return {
    ...split,
    lo: regressionTree(x, y, lo, columns, depth - 1, minLeaf),
    hi: regressionTree(x, y, hi, columns, depth - 1, minLeaf),
  };
}

function treeValue(tree, x) {
  while (tree.value == null) {
    tree = x[tree.column] <= tree.threshold ? tree.lo : tree.hi;
  }
  return tree.value;
}

function treeModels(samples) {
  const x = samples.map(features);
  const y = samples.map((row) => row.remaining / row.horizon);
  const days = [...Map.groupBy(samples.keys(), (i) => samples[i].day).values()];
  const featureColumns = x[0].map((_, i) => i).slice(1);
  let seed = 12345;
  const random = (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * limit);
  };
  const randomColumns = () => {
    const columns = featureColumns.slice();
    for (let i = 0; i < 5; i++) {
      const swap = i + random(columns.length - i);
      [columns[i], columns[swap]] = [columns[swap], columns[i]];
    }
    return columns.slice(0, 5);
  };

  const forest = Array.from({ length: 16 }, () => {
    const indexes = days.flatMap(() => days[random(days.length)]);
    return regressionTree(x, y, indexes, randomColumns, 3, 30);
  });

  const indexes = [...samples.keys()];
  const initial = quantile(
    y.slice().sort((a, b) => a - b),
    0.5,
  );
  const fitted = y.map(() => initial);
  const boosted = Array.from({ length: 18 }, () => {
    const residual = y.map((value, i) => clamp(value - fitted[i], -12, 12));
    const tree = regressionTree(
      x,
      residual,
      indexes,
      () => featureColumns,
      1,
      30,
    );
    for (let i = 0; i < y.length; i++)
      fitted[i] += 0.24 * treeValue(tree, x[i]);
    return tree;
  });
  return {
    forest: (row) => {
      const input = features(row);
      return mean(forest.map((tree) => treeValue(tree, input))) * row.horizon;
    },
    boosted: (row) => {
      const input = features(row);
      const update = boosted.reduce(
        (sum, tree) => sum + treeValue(tree, input),
        0,
      );
      return (initial + 0.24 * update) * row.horizon;
    },
  };
}

function fitEmpirical(samples) {
  const groups = Map.groupBy(
    samples,
    (row) => row.horizon * 100 + row.snapshot,
  );
  for (const records of groups.values()) {
    records.sort((a, b) => a.remaining - b.remaining);
  }
  const empirical = (row, mode) => {
    const records = groups.get(row.horizon * 100 + row.snapshot);
    if (!records?.length) return null;
    if (mode === "survival") {
      return {
        point: quantile(records, 0.5).remaining,
        upper: quantile(records, 0.9).remaining,
      };
    }
    const weights = records.map((candidate) => {
      const recent = decay(row.day - candidate.day, 90);
      const position = decay(row.block - candidate.block, 6);
      const evening = decay(row.anchor - candidate.anchor, 100);
      const pace = decay(row.tempo - candidate.tempo, 9);
      const weekday = (row.day - candidate.day) % 7 === 0 ? 1.5 : 1;
      return mode === "context"
        ? recent * (0.3 + 0.7 * position * evening) * weekday
        : recent * (0.15 + 0.85 * position * evening * pace);
    });
    return {
      point: weightedQuantile(records, weights, 0.5),
      upper: weightedQuantile(records, weights, 0.9),
    };
  };
  return {
    survival: (row) => empirical(row, "survival"),
    context: (row) => empirical(row, "context"),
    kernel: (row) => empirical(row, "kernel"),
  };
}

export function fitBlockCandidates(samples) {
  return {
    ...fitEmpirical(samples),
    huber: robustRegression(samples, 8),
    ridge: robustRegression(samples, Infinity),
    ...treeModels(samples),
  };
}
