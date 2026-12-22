const weekdays = 7;
const clip = (value) => Math.max(0, Math.min(value, 1));
export const evidenceHours = [6, 12, 18, 21, 24, 27];

export const openSignal = (context) =>
  context.prepAge != null ? "prep" : context.activity ? "activity" : "quiet";

export function openFeatures(context, family) {
  if (family === "pooled") return [1];
  const { day, horizon, minute, prepAge, gap, recentRate, weekdayRate } =
    context;
  const dow = (((day + 4) % weekdays) + weekdays) % weekdays;
  const row = [
    1,
    ...Array.from({ length: weekdays }, (_, i) => Number(i === dow)),
    recentRate - 0.5,
    weekdayRate - 0.5,
    clip(gap / 14),
  ];
  if (family === "calendar") return row;
  const today = horizon === 0;
  const updates = [
    ...row,
    Number(today),
    today ? clip((minute - 12 * 60) / 720) : 0,
    today ? clip((minute - 18 * 60) / 360) : 0,
    today && prepAge != null ? 1 : 0,
    today && prepAge != null ? clip(prepAge / 240) : 0,
    today ? 0 : (horizon - 1) / 5,
  ];
  if (family === "updates") return updates;
  const late = today ? clip((minute - 12 * 60) / 900) : 0;
  return [
    ...updates,
    Number(context.activity),
    late * Number(!context.activity),
    late * Number(context.activity),
    context.observedRate - 0.5,
  ];
}

export const sigmoid = (value) => 1 / (1 + Math.exp(-value));
export const openOffset = (context, family) =>
  family === "adaptive" || family === "rolling"
    ? Math.log(context.observedRate / (1 - context.observedRate))
    : 0;

export function predictOpen(context, model) {
  if (model.family === "rolling") return context.observedRate;
  if (model.family === "events") {
    const prior = context.observedRate;
    if (context.horizon)
      return model.future === "rolling" ? prior : (prior + 0.5) / 2;
    const hour = context.minute / 60;
    const start = evidenceHours.findLastIndex((value) => value <= hour);
    const lo = Math.max(0, start);
    const hi = Math.min(lo + 1, evidenceHours.length - 1);
    const mix =
      lo === hi
        ? 0
        : clip(
            (hour - evidenceHours[lo]) /
              (evidenceHours[hi] - evidenceHours[lo]),
          );
    const signal = openSignal(context);
    const likelihood =
      model.evidence[lo][signal] * (1 - mix) + model.evidence[hi][signal] * mix;
    return sigmoid(Math.log(prior / (1 - prior)) + likelihood);
  }
  const row = openFeatures(context, model.family);
  const logOdds = row.reduce(
    (sum, x, i) => sum + x * model.coefficients[i],
    openOffset(context, model.family),
  );
  return sigmoid(logOdds);
}
