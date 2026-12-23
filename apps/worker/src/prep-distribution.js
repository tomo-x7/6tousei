const firstMinute = 6 * 60;
const lastMinute = 30 * 60;
const hour = 60;
const quarter = 15;

export function eligibleBeforePrep({
  minute,
  status,
  open,
  signup,
  prep,
  prepSeen,
  hasCalls,
  afterMorning,
}) {
  return (
    minute != null &&
    status === "unknown" &&
    open == null &&
    signup == null &&
    prep == null &&
    !prepSeen &&
    !hasCalls &&
    !afterMorning
  );
}

function weightedQuantile(sorted, total, fraction) {
  let remaining = fraction * total;
  for (const { minute, weight } of sorted) {
    remaining -= weight;
    if (remaining <= 0) return minute;
  }
  return sorted.at(-1).minute;
}

function narrowWindow(points, total) {
  let end = 0;
  let mass = 0;
  let best = [points[0].minute, points.at(-1).minute];
  for (let start = 0; start < points.length; start++) {
    while (end < points.length && mass < total * 0.8) {
      mass += points[end].weight;
      end++;
    }
    if (mass < total * 0.8) break;
    const from = points[start].minute;
    const to = points[end - 1].minute;
    if (to - from < best[1] - best[0]) best = [from, to];
    mass -= points[start].weight;
  }
  return best;
}

function mostLikelyHours(bins) {
  const included = new Set();
  let mass = 0;
  for (const [index, weight] of Array.from(bins.entries()).sort(
    (a, b) => b[1] - a[1],
  )) {
    if (mass >= 0.8 || weight === 0) break;
    mass += weight;
    included.add(index);
  }
  const ranges = [];
  for (const index of [...included].sort((a, b) => a - b)) {
    const from = firstMinute + index * hour;
    const previous = ranges.at(-1);
    if (previous?.to === from) previous.to += hour;
    else ranges.push({ from, to: from + hour });
  }
  return ranges;
}

export function timingDistribution(history, { day, minute }, field, config) {
  const points = [];
  let samples = 0;
  for (const [previous, outcome] of history) {
    const observed = outcome[field];
    const age = day - previous;
    if (
      age <= 0 ||
      age > config.maxAge ||
      outcome.status === "closed" ||
      observed == null ||
      observed < firstMinute ||
      observed >= lastMinute ||
      (config.futureOnly && observed < minute)
    )
      continue;
    const weekday = age % 7 === 0 ? config.weekdayWeight : 1;
    const clock = config.pastHalfLife
      ? 2 ** (-Math.max(0, minute - observed) / config.pastHalfLife)
      : 1;
    const weight = 2 ** (-age / config.halfLife) * weekday * clock;
    samples++;
    points.push({
      minute: observed,
      weight: config.smoothing ? weight / 2 : weight,
    });
    if (config.smoothing) {
      const floor = config.futureOnly ? minute : firstMinute;
      points.push(
        {
          minute: Math.max(floor, observed - config.smoothing),
          weight: weight / 4,
        },
        {
          minute: Math.min(lastMinute - 1, observed + config.smoothing),
          weight: weight / 4,
        },
      );
    }
  }
  if (samples < config.minDays) return null;
  points.sort((a, b) => a.minute - b.minute);
  const total = points.reduce((sum, p) => sum + p.weight, 0);
  const [lower, upper] = config.shortest
    ? narrowWindow(points, total)
    : [
        weightedQuantile(points, total, 0.1),
        weightedQuantile(points, total, 0.9),
      ];
  const from = Math.floor(lower / quarter) * quarter;
  const to = Math.ceil(upper / quarter) * quarter;
  const median = weightedQuantile(points, total, 0.5);
  const bins = Array.from(
    { length: (lastMinute - firstMinute) / hour },
    () => 0,
  );
  for (const { minute: time, weight } of points)
    bins[Math.floor((time - firstMinute) / hour)] += weight / total;
  return {
    from,
    to,
    median,
    samples,
    firstMinute,
    binMinutes: hour,
    bins,
    likelyHours: mostLikelyHours(bins),
  };
}
