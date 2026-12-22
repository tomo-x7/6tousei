export const advanceFastPace = (fast) => 0.12 + 0.76 * fast;

const mass = (value, center, width) =>
  Math.exp(-0.5 * ((value - center) / width) ** 2) / width;

export function updateFastPace(fast, rate) {
  const value = Math.max(4, Math.min(65, rate));
  const priorFast = advanceFastPace(fast);
  const fastMass = priorFast * mass(value, 17, 9);
  return fastMass / (fastMass + (1 - priorFast) * mass(value, 30, 12));
}

// Condition the next interval on the absence of a call through the current age.
export function paceRegimeWait(fast, age) {
  const priorFast = advanceFastPace(fast);
  const lower = Math.floor(age) + 1;
  const upper = Math.max(lower + 30, 80);
  let fastMass = 0;
  let slowMass = 0;
  const weights = [];
  for (let delay = lower; delay <= upper; delay++) {
    const a = priorFast * mass(delay, 17, 9);
    const b = (1 - priorFast) * mass(delay, 30, 12);
    fastMass += a;
    slowMass += b;
    weights.push(a + b);
  }
  const total = fastMass + slowMass;
  if (!total) return { remaining: 0, fast: null };
  let half = total / 2;
  const median = weights.findIndex((weight) => (half -= weight) <= 0);
  return { remaining: lower + median - age, fast: fastMass / total };
}
