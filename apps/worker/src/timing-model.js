import { tuning } from "./tuning.js";

const evening = tuning.eveningHour * 60;

function weightedMedian(points) {
  if (!points.length) return null;
  points.sort((a, b) => a.minute - b.minute);
  const total = points.reduce((sum, { weight }) => sum + weight, 0);
  let sum = 0;
  for (const { minute, weight } of points) {
    sum += weight;
    if (sum >= total / 2) return minute;
  }
  return points.at(-1).minute;
}

const menuGroups = [
  [/冷やし|ひやし/, "冷やし系"],
  [/つけ(?:麺|めん)/, "つけ麺"],
  [/まぜ(?:麺|めん)|混ぜ(?:麺|めん)|汁なし|油(?:そば|麺)/, "まぜ麺・汁なし"],
  [/ブルドッ?ク/, "ブルドック"],
  [/ブラック/, "ブラック"],
  [/味噌|みそ/, "味噌系"],
  [/濃厚|こってり|コッテリ/, "濃厚・こってり系"],
  [/煮干|にぼし|ニボシ|にぼ/, "煮干し系"],
  [/醤油|しょうゆ|正油/, "醤油系"],
  [/塩|しお/, "塩系"],
  [/タンメン|たんめん/, "タンメン"],
  [/中華(?:そば|蕎麦)/, "中華そば"],
];

export function menuTypes(menu) {
  const found = new Set();
  for (const item of menu.normalize("NFKC").split("・")) {
    const label = menuGroups.find(([pattern]) => pattern.test(item))?.[1];
    if (label) found.add(label);
  }
  return [...found];
}

function contextualTiming(
  history,
  { day, minute, open, signup, prep },
  config,
  fields,
) {
  const points = { start: [], signup: [] };
  const analogs = { start: [], signup: [] };
  let total = 0;
  let late = 0;
  const weekdayWeight = config.weekdayWeight;
  for (const [date, d] of history) {
    if (d.start == null || d.status === "closed" || date >= day) continue;
    if (config.sessionByClock && minute != null && d.start < minute) continue;
    const age = day - date;
    if (age > config.maxAge) continue;
    const weight =
      2 ** (-age / config.halfLife) *
      ((day - date) % 7 === 0 ? weekdayWeight : 1);
    total += weight;
    if (d.start >= evening) late += weight;
  }
  const night =
    open != null
      ? open >= evening
      : (signup ?? prep) != null
        ? (signup ?? prep) >= evening
        : total
          ? late >= total / 2
          : minute >= evening;
  for (const [date, d] of history) {
    if (d.status === "closed" || date >= day || day - date > config.maxAge)
      continue;
    const age = day - date;
    let weight =
      2 ** (-age / config.halfLife) *
      ((day - date) % 7 === 0 ? weekdayWeight : 1);
    const session = d.start ?? d.signup;
    if (session == null) continue;
    if (session >= evening !== Boolean(night))
      weight *= config.otherSessionWeight;
    for (const key of fields) {
      const time = d[key];
      if (time == null) continue;
      points[key].push({ date, minute: time, weight });
      const anchor = key === "start" ? signup : open;
      const historicalAnchor = key === "start" ? d.signup : d.start;
      if (anchor != null && historicalAnchor != null) {
        const delay = time - historicalAnchor;
        if ((key === "start" ? delay : -delay) >= 0 && Math.abs(delay) <= 240) {
          const similarity =
            1 / (1 + ((historicalAnchor - anchor) / config.clockScale) ** 2);
          analogs[key].push({
            date,
            minute: anchor + delay,
            weight: weight * similarity,
          });
          continue;
        }
      }
      if (anchor == null && prep != null && d.preparing != null) {
        const delay = time - d.preparing;
        if (delay >= 0 && delay <= tuning.prepWindowMinutes) {
          const similarity =
            1 / (1 + ((d.preparing - prep) / config.clockScale) ** 2);
          analogs[key].push({
            date,
            minute: prep + delay,
            weight: weight * similarity,
          });
        }
      }
    }
  }
  return Object.fromEntries(
    fields.map((key) => {
      const earliest = key === "start" ? signup : null;
      const latest = key === "signup" ? open : null;
      const valid = (p) =>
        (earliest == null || p.minute >= earliest) &&
        (latest == null || p.minute <= latest);
      const analog = analogs[key].filter(valid);
      const absolute = points[key].filter(valid);
      const landmark = key === "start" ? signup : open;
      let pool;
      if (analog.length >= config.minAnalogs) {
        pool = [...analog];
        if (landmark == null && config.analogMix < 1) {
          const analogWeight = pool.reduce((sum, p) => sum + p.weight, 0);
          const baseWeight = absolute.reduce((sum, p) => sum + p.weight, 0);
          const scale =
            (analogWeight * (1 / config.analogMix - 1)) / baseWeight;
          if (baseWeight)
            pool.push(
              ...absolute.map((p) => ({ ...p, weight: p.weight * scale })),
            );
        }
      } else if ((landmark ?? prep) == null) {
        pool = absolute;
      } else {
        return [key, null];
      }
      if (config.clock && minute != null) {
        const surviving = pool.filter((p) => p.minute >= minute);
        if (surviving.length >= config.minSurviving) pool = surviving;
      }
      if (pool.length < config.minSamples) return [key, null];
      const median = weightedMedian(pool);
      const start =
        Math.round(median / tuning.roundMinutes) * tuning.roundMinutes;
      return [
        key,
        {
          minute: Math.max(earliest ?? 0, Math.min(latest ?? Infinity, start)),
          n: new Set(pool.map((point) => point.date)).size,
        },
      ];
    }),
  );
}

function predictMenu(history, day, config, menuCache) {
  const frequencies = new Map();
  let n = 0;
  for (const [date, d] of history) {
    if (
      !d.menu ||
      d.status === "closed" ||
      date >= day ||
      day - date > config.maxAge
    )
      continue;
    let labels = menuCache.get(d.menu);
    if (!labels) {
      labels = menuTypes(d.menu);
      menuCache.set(d.menu, labels);
    }
    if (!labels.length) continue;
    n++;
    const age = day - date;
    const weight =
      2 ** (-age / config.halfLife) *
      ((day - date) % 7 === 0 ? config.weekdayWeight : 1);
    for (const label of labels) {
      const found = frequencies.get(label) ?? { label, count: 0, weight: 0 };
      found.count++;
      found.weight += weight;
      frequencies.set(label, found);
    }
  }
  const type = [...frequencies.values()].sort((a, b) => b.weight - a.weight)[0];
  return type && n >= config.minSamples ? { ...type, n } : null;
}

export function predictTiming(history, context, settings) {
  if (!settings) return {};
  const fields = [];
  if (settings.start !== false && context.open == null) fields.push("start");
  if (settings.signup !== false && context.wantsSignup) fields.push("signup");
  const estimates =
    settings.time && fields.length
      ? contextualTiming(history, context, settings.time, fields)
      : {};
  return {
    ...estimates,
    menu:
      settings.menu && context.wantsMenu
        ? predictMenu(history, context.day, settings.menu, context.menuCache)
        : null,
  };
}
