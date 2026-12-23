const tolerance = 30;

export function timingAccuracy(errors) {
  if (!errors.length) return null;
  const sorted = [...errors].sort((a, b) => a - b);
  const within30 = errors.filter((error) => error <= tolerance).length;
  const percentile = (q) => sorted[Math.ceil(errors.length * q) - 1];
  return {
    mae: errors.reduce((sum, error) => sum + error, 0) / errors.length,
    within30,
    within30Pct: (100 * within30) / errors.length,
    p90: percentile(0.9),
    p95: percentile(0.95),
  };
}

// Candidate loss expressed in minutes. A miss outside the useful window adds
// one window's worth to the usual absolute-error loss.
export function minimizeTimingLoss(points, { from, to }) {
  const weighted = points.filter((point) => point.weight > 0);
  if (!weighted.length || from > to) return null;
  let best = null;
  let bestLoss = Infinity;
  for (let minute = from; minute <= to; minute += 5) {
    const loss = weighted.reduce((sum, point) => {
      const error = Math.abs(minute - point.minute);
      return sum + point.weight * (error + (error > tolerance ? tolerance : 0));
    }, 0);
    if (loss < bestLoss) {
      bestLoss = loss;
      best = minute;
    }
  }
  return best;
}

// Apply to paired predictions for the same targets. Tail errors are diagnostic.
export function improvesTiming(candidate, baseline) {
  return (
    candidate != null &&
    baseline != null &&
    candidate.mae <= baseline.mae &&
    candidate.within30 >= baseline.within30 &&
    (candidate.mae < baseline.mae || candidate.within30 > baseline.within30)
  );
}
