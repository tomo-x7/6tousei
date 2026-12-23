import { blockIndex } from "./call-model.js";
import { nextCallMedians } from "./next-call-medians.js";
import { paceRegimeWait, updateFastPace } from "./pace-regime.js";

export const nextCallTuning = Object.freeze({
  enabled: true,
  empiricalFrom: 20,
  regimeFrom: 30,
  stopAt: 40,
});

// Refine the first visible point only. The v2 upper time and row gates stay fixed.
export function nextCallPoint(
  calls,
  current,
  projections,
  end,
  medians = nextCallMedians,
) {
  const [first, second] = projections;
  if (
    !first ||
    first.lateCall == null ||
    (Number.isInteger(end) && first.call >= end)
  )
    return first?.call;
  const latest = calls.at(-1);
  const age = current - latest.minute;
  const { empiricalFrom, regimeFrom, stopAt } = nextCallTuning;
  if (age < empiricalFrom || age >= stopAt) return first.call;

  let candidate;
  if (age < regimeFrom) {
    const median = medians[age - empiricalFrom];
    if (median == null) return first.call;
    candidate = latest.minute + median;
  } else {
    let fast = 0.5;
    for (let i = 1; i < calls.length; i++) {
      const currentCall = calls[i];
      const previous = calls[i - 1];
      const distance =
        blockIndex(currentCall.block) - blockIndex(previous.block);
      if (distance > 0)
        fast = updateFastPace(
          fast,
          (currentCall.minute - previous.minute) / distance,
        );
    }
    candidate = current + paceRegimeWait(fast, age).remaining;
  }
  const maximum = Math.min(
    first.lateCall,
    second?.call ?? Infinity,
    Number.isInteger(end) ? end - 1 : Infinity,
  );
  return Math.max(current, Math.min(maximum, candidate));
}
