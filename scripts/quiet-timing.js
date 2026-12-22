// Conditional event timing while no current-session landmark is visible.
const fields = ["start", "signup"];
const binMinutes = 15;

export function quietTimingEligible(context) {
  return (
    context.status === "unknown" &&
    context.minute != null &&
    context.minute >= 18 * 60 &&
    context.prep == null &&
    context.open == null &&
    context.signup == null &&
    !context.afterMorning
  );
}

function eventDistribution(
  samples,
  low,
  { halfLife, weekdayWeight, width, mode },
  day,
) {
  const points = samples.map(([date, minute]) => ({
    minute,
    weight:
      2 ** ((date - day) / halfLife) *
      ((day - date) % 7 === 0 ? weekdayWeight : 1),
  }));
  if (mode === "km") return points.filter(({ minute }) => minute >= low);
  const grid = [];
  let survival = 1;
  for (let minute = 360; minute < 1800; minute += binMinutes) {
    let events = 0;
    let risk = 0;
    for (const point of points) {
      const bin = Math.floor(point.minute / binMinutes) * binMinutes;
      const delta = Math.abs(bin - minute);
      if (mode === "kde") {
        events += point.weight * Math.exp(-0.5 * (delta / width) ** 2);
      } else {
        if (delta <= width)
          events += point.weight / ((2 * width) / binMinutes + 1);
        const exposed = Math.max(
          0,
          Math.min(
            1,
            (bin - minute + width + binMinutes) / (2 * width + binMinutes),
          ),
        );
        risk += point.weight * exposed;
      }
    }
    let weight = events;
    if (mode === "hazard") {
      const hazard = Math.min(0.98, (events + 0.01) / (risk + 0.5));
      weight = survival * hazard;
      survival *= 1 - hazard;
    }
    if (minute >= low) grid.push({ minute, weight });
  }
  return grid;
}

export function predictQuietTiming(history, context, baseline, variants) {
  const estimates = {};
  if (!quietTimingEligible(context)) return estimates;
  for (const field of fields) {
    const settings = variants[field];
    if (
      !settings ||
      baseline[field] == null ||
      (field === "signup" && !context.wantsSignup)
    )
      continue;
    const samples = history
      .filter(
        ([, d]) =>
          d.status !== "closed" &&
          Number.isFinite(d[field]) &&
          d[field] >= 360 &&
          d[field] < 1800,
      )
      .map(([day, d]) => [day, d[field]]);
    const n = samples.filter(([, value]) => value >= context.minute).length;
    if (n < settings.minSurviving) continue;
    const points = eventDistribution(
      samples,
      context.minute,
      settings,
      context.day,
    ).sort((a, b) => a.minute - b.minute);
    const target = points.reduce((sum, point) => sum + point.weight, 0) / 2;
    let total = 0;
    const median = points.find((point) => (total += point.weight) >= target);
    if (!median || target <= 0) continue;
    const minute = Math.max(
      context.minute,
      Math.round(
        (median.minute * settings.mix + baseline[field] * (1 - settings.mix)) /
          5,
      ) * 5,
    );
    estimates[field] = { minute, n };
  }
  const start = estimates.start?.minute ?? baseline.start;
  const signup = estimates.signup?.minute ?? baseline.signup;
  if (start != null && signup != null && signup > start) return {};
  return estimates;
}
