// Candidate point estimates conditional on a visible preparation post.
// Historical rows are [serviceDay, opening, signup, preparation].
const DAY_LIMIT = 56;
const MAX_LAG = 240;
const fields = ["start", "signup"];

function median(points, quantile = 0.5) {
  points.sort((a, b) => a.delay - b.delay);
  let remaining = points.reduce((sum, p) => sum + p.weight, 0) * quantile;
  for (const p of points) {
    remaining -= p.weight;
    if (remaining <= 0) return p.delay;
  }
  return points.at(-1)?.delay ?? null;
}

function preparationLags(history, context, key, options) {
  const column = key === "start" ? 1 : 2;
  const points = [];
  for (const row of history) {
    const [day, , , preparation] = row;
    const target = row[column];
    const age = context.day - day;
    if (age <= 0 || age > DAY_LIMIT || target == null || preparation == null)
      continue;
    const delay = target - preparation;
    if (delay < 0 || delay > (options.maxDelay ?? MAX_LAG)) continue;
    const distance = (preparation - context.prep) / options.clockWidth;
    const weight = 2 ** (-age / options.halfLife) / (1 + distance ** 2);
    points.push({ delay, weight });
  }
  return points;
}

function conditionalDelay(points, elapsed, options) {
  if (options.distribution === "windowLoss") {
    return minimizeTimingLoss(
      points
        .filter((p) => p.delay >= elapsed)
        .map(({ delay, weight }) => ({ minute: delay, weight })),
      { from: Math.ceil(elapsed / 5) * 5, to: MAX_LAG },
    );
  }
  if (options.distribution === "unconditional") return median(points);
  if (options.distribution === "empirical") {
    return median(points.filter((p) => p.delay >= elapsed));
  }
  // Smear rounded or publication-time delays over adjacent minutes.
  const support = [];
  for (const { delay, weight } of points) {
    for (const offset of [-10, 0, 10]) {
      const minute = delay + offset;
      if (minute >= elapsed && minute <= MAX_LAG)
        support.push({
          delay: minute,
          weight: offset ? weight / 4 : weight / 2,
        });
    }
  }
  return median(support);
}

export const prepCandidates = Object.freeze({
  windowLoss: {
    mode: "relative",
    distribution: "windowLoss",
    clockWidth: 100,
    halfLife: 30,
    mix: 1,
    minDays: 2,
  },
  windowLossBlend: {
    mode: "relative",
    distribution: "windowLoss",
    clockWidth: 100,
    halfLife: 30,
    mix: 0.5,
    minDays: 2,
  },
  clockFloor: { mode: "floor" },
  prepFixed: { mode: "fixed", openingLag: 45, signupLag: 15 },
  empirical: {
    mode: "relative",
    distribution: "unconditional",
    clockWidth: 100,
    halfLife: 30,
    mix: 1,
    minDays: 2,
  },
  survival: {
    mode: "relative",
    distribution: "empirical",
    clockWidth: 100,
    halfLife: 30,
    mix: 1,
    minDays: 2,
  },
  survivalHalf: {
    mode: "relative",
    distribution: "empirical",
    clockWidth: 100,
    halfLife: 30,
    mix: 0.5,
    minDays: 2,
  },
  smoothedHalf: {
    mode: "relative",
    distribution: "smoothed",
    clockWidth: 100,
    halfLife: 30,
    mix: 0.5,
    minDays: 2,
  },
  smoothedRecent: {
    mode: "relative",
    distribution: "smoothed",
    clockWidth: 65,
    halfLife: 14,
    mix: 0.75,
    minDays: 2,
  },
  smoothedWide: {
    mode: "relative",
    distribution: "smoothed",
    clockWidth: 200,
    halfLife: 45,
    mix: 0.75,
    minDays: 2,
  },
  earlyExtended: {
    mode: "relative",
    distribution: "empirical",
    clockWidth: 90,
    halfLife: 45,
    mix: 0.75,
    minDays: 2,
    maxDelay: 1080,
    before: 17 * 60,
  },
  lateTypeOnly: {
    mode: "relative",
    distribution: "empirical",
    clockWidth: 90,
    halfLife: 45,
    mix: 0.75,
    minDays: 2,
    after: 17 * 60,
  },
});

export function prepTiming(
  history,
  context,
  baseline,
  options,
  enabled = fields,
) {
  const { minute, prep } = context;
  if (
    prep == null ||
    minute == null ||
    minute < prep ||
    minute - prep > MAX_LAG ||
    context.hasCalls ||
    context.afterMorning ||
    prep >= (options.before ?? Infinity) ||
    prep < (options.after ?? -Infinity)
  )
    return {};
  const output = {};
  for (const key of enabled) {
    if (
      baseline[key] == null ||
      (key === "start" && context.open != null) ||
      (key === "signup" && !context.wantsSignup)
    )
      continue;
    let estimate = baseline[key];
    let n = 0;
    if (options.mode === "fixed") {
      estimate =
        prep + (key === "start" ? options.openingLag : options.signupLag);
    } else if (options.mode === "relative") {
      const points = preparationLags(history, context, key, options);
      n = points.length;
      if (n < options.minDays) continue;
      const delay = conditionalDelay(points, minute - prep, options);
      if (delay == null) continue;
      estimate =
        options.mix * (prep + delay) + (1 - options.mix) * baseline[key];
    }
    output[key] = { minute: Math.max(minute, Math.round(estimate / 5) * 5), n };
  }
  const start = output.start?.minute ?? baseline.start;
  const signup = output.signup?.minute ?? baseline.signup;
  return start != null && signup != null && start < signup ? {} : output;
}
import { minimizeTimingLoss } from "./timing-accuracy.js";
