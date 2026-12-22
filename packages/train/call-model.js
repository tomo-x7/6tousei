import { callQuantiles } from "./call-quantiles.js";

export const callTuning = Object.freeze({
  priorPace: 21,
  priorIntervals: 2,
  minPace: 22,
  maxPace: 28,
  elapsedBucketMinutes: 10,
  medianUpdateAfter: 20,
  medianWeight: 1 / 3,
  minSamples: 20,
  upperPercentile: 0.95,
  maxHorizon: 6,
  maxElapsed: 60,
});

export const blockIndex = (block) => block.charCodeAt(0) - 65;

export function callPace(first, latest) {
  const config = callTuning;
  const intervals = blockIndex(latest.block) - blockIndex(first.block);
  if (!intervals) return config.priorPace;
  const elapsed = latest.minute - first.minute;
  const shrunk = Math.ceil(
    (config.priorIntervals * config.priorPace + elapsed) /
      (config.priorIntervals + intervals),
  );
  return Math.max(config.minPace, Math.min(config.maxPace, shrunk));
}

// Quantiles condition on no next call having been seen by the elapsed bucket.
function callTiming(latest, horizon, current, pace, quantiles = callQuantiles) {
  const config = callTuning;
  const age = Math.max(0, current - latest.minute);
  const baseline =
    Math.max(current, latest.minute + pace) + (horizon - 1) * pace;
  const bucket = Math.floor(age / config.elapsedBucketMinutes);
  const sample =
    age <= config.maxElapsed ? quantiles[bucket]?.[horizon - 1] : null;
  if (!sample) return { call: baseline, lateCall: null };
  const [median, upper] = sample;
  const call =
    age < config.medianUpdateAfter
      ? baseline
      : Math.max(
          current,
          Math.round(
            (1 - config.medianWeight) * baseline +
              config.medianWeight * (latest.minute + median),
          ),
        );
  return { call, lateCall: Math.max(call, current, latest.minute + upper) };
}

export function projectCallTimes(latest, current, pace, limit, quantiles) {
  let previousCall = -Infinity;
  let previousUpper = -Infinity;
  return Array.from({ length: limit }, (_, i) => {
    const timing = callTiming(latest, i + 1, current, pace, quantiles);
    const call = Math.max(previousCall, timing.call);
    previousCall = call;
    const lateCall =
      timing.lateCall == null
        ? null
        : Math.max(previousUpper, timing.lateCall, call);
    if (lateCall != null) previousUpper = lateCall;
    return { call, lateCall };
  });
}
