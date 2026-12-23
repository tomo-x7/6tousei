import { minimizeTimingLoss } from "./timing-accuracy.js";

const fields = ["start", "signup"];
const serviceEnd = 30 * 60;

export function prePrepEligible(context) {
  return (
    context.minute != null &&
    context.status === "unknown" &&
    !context.hasA &&
    !context.prepSeen &&
    context.prep == null &&
    context.open == null &&
    context.signup == null &&
    !context.afterMorning
  );
}

function conditionalTime(history, context, field, option) {
  const stop = serviceEnd;
  const points = [];
  for (const [day, value] of history) {
    const minute = value[field];
    const age = context.day - day;
    if (
      value.status === "closed" ||
      minute == null ||
      minute < 360 ||
      minute >= stop ||
      age <= 0 ||
      age > 56
    )
      continue;
    const weight =
      2 ** (-age / option.halfLife) * (age % 7 === 0 ? option.weekday : 1);
    points.push({ minute, weight });
  }
  const survivors = points.filter(({ minute }) => minute >= context.minute);
  if (survivors.length < option.minimum) return null;
  const n = survivors.length;
  let distribution = survivors.sort((a, b) => a.minute - b.minute);
  if (option.width > 0) {
    const first = Math.ceil(context.minute / 15) * 15;
    distribution = [];
    for (let minute = first; minute < stop; minute += 15) {
      let weight = 0;
      for (const point of points) {
        const distance = Math.abs(point.minute - minute);
        weight +=
          point.weight * Math.max(0, 1 - distance / (option.width + 15));
      }
      distribution.push({ minute, weight });
    }
  }
  if (option.windowLoss) {
    const from = Math.ceil(context.minute / 5) * 5;
    const minute = minimizeTimingLoss(distribution, { from, to: stop - 1 });
    return minute == null ? null : { minute, n };
  }
  const target = distribution.reduce((sum, point) => sum + point.weight, 0) / 2;
  let accumulated = 0;
  const median = distribution.find(
    ({ weight }) => (accumulated += weight) >= target,
  );
  return median && target > 0 ? { minute: median.minute, n } : null;
}

export function predictPrePrep(history, context, baseline, configuration) {
  const result = {};
  if (!prePrepEligible(context)) return result;
  for (const field of fields) {
    const option = configuration[field];
    if (!option || (field === "signup" && !context.wantsSignup)) continue;
    const timing = option.floor
      ? baseline[field] == null
        ? null
        : { minute: baseline[field], n: 0 }
      : conditionalTime(history, context, field, option);
    if (!timing) continue;
    const proposal =
      baseline[field] == null
        ? timing.minute
        : timing.minute * option.mix + baseline[field] * (1 - option.mix);
    result[field] = {
      minute: Math.max(context.minute, Math.round(proposal / 5) * 5),
      n: timing.n,
    };
  }
  const start = result.start?.minute ?? baseline.start;
  const signup = result.signup?.minute ?? baseline.signup;
  return start != null && signup != null && signup > start ? {} : result;
}
