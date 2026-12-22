import { readFileSync } from "node:fs";
import { buildForecastData, serviceDate } from "./forecast-data.js";
import { callBlocksAt, forecast } from "../apps/worker/src/forecast.js";
import { timingCandidate } from "../apps/worker/src/tuning.js";

const minuteMs = 60000;
const dayMs = 86400000;
const midnight = (date) => Date.parse(date + "T00:00:00+09:00");
const visibleAt = (p) => Math.max(p.ms, p.firstSeenAt ?? p.ms);
const rank = (values, q) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(q * sorted.length) - 1];
};

function score(rows) {
  if (!rows.length) return { n: 0 };
  const names = Object.keys(rows[0].errors).filter((name) =>
    rows.every((r) => r.errors[name] != null),
  );
  return {
    n: rows.length,
    usedCallAnchor: rows.filter((r) => r.anchored).length,
    sameSessionBeforeAnnouncedTime: rows.filter((r) => r.lead >= 0).length,
    models: Object.fromEntries(
      names.map((name) => {
        const errors = rows.map((r) => r.errors[name]);
        return [
          name,
          {
            mae: Number(
              (errors.reduce((sum, n) => sum + n, 0) / rows.length).toFixed(2),
            ),
            p90: rank(errors, 0.9),
          },
        ];
      }),
    ),
  };
}

function replay(input, { split = "2026-10-01" } = {}) {
  const { posts, days } = buildForecastData(input);
  const feeds = ["menya6tousei", "oyobidashi6star"].map((account) =>
    posts.filter((p) => p.account === account),
  );
  const firstA = new Map();
  for (const p of feeds[1]) {
    if (!callBlocksAt(p.text, p.ms).includes("A")) continue;
    const date = serviceDate(p.ms);
    if (serviceDate(visibleAt(p)) !== date) continue;
    const callMinute = Math.floor((p.ms - midnight(date)) / minuteMs);
    const key = date + ":" + callMinute;
    if (!firstA.has(key)) firstA.set(key, p);
  }
  const paired = days.flatMap((day) => {
    const call = day.calls.filter((c) => c.block === "A");
    if (!day.open || day.start == null || call.length !== 1) return [];
    const p = firstA.get(day.date + ":" + call[0].minute);
    if (!p) return [];
    return [
      {
        day,
        call: call[0].minute,
        seen: visibleAt(p),
        lead: day.start - call[0].minute,
      },
    ];
  });
  const results = [];
  for (const row of paired) {
    const visible = feeds.flatMap((feed, i) =>
      feed
        .filter((p) => visibleAt(p) <= row.seen)
        .slice(i ? -90 : -260)
        .map((p) => (p.analyzedAt > row.seen ? { ...p, hints: undefined } : p)),
    );
    const [nowcast] = forecast(visible, new Date(row.seen), {
      timingModel: timingCandidate,
    });
    if (
      row.day.date !== nowcast.date ||
      nowcast.start == null ||
      !nowcast.estimatedStart ||
      !nowcast.calls.some((c) => c.block === "A" && c.minute === row.call)
    )
      continue;
    const [anchored] = forecast(visible, new Date(row.seen), {
      timingModel: timingCandidate,
      useCallOpening: true,
    });
    const examples = paired.filter(
      (old) =>
        old.day.date < row.day.date &&
        old.day.observedAt != null &&
        old.day.observedAt <= row.seen &&
        row.seen - old.day.observedAt <= 180 * dayMs &&
        Math.abs(old.lead) <= 120,
    );
    const lead =
      examples.length >= 5
        ? rank(
            examples.map((old) => old.lead),
            0.5,
          )
        : null;
    const target = row.day.start;
    results.push({
      date: row.day.date,
      lead: row.lead,
      anchored: anchored.startSource === "firstCall",
      errors: {
        v2: Math.abs(nowcast.start - target),
        runtime: Math.abs(anchored.start - target),
        useA: Math.abs(row.call - target),
        offsetA: lead == null ? null : Math.abs(row.call + lead - target),
        mixedA:
          lead == null
            ? null
            : Math.abs(
                Math.round((nowcast.start + row.call + lead) / 2) - target,
              ),
      },
    });
  }
  return {
    pairedDays: paired.length,
    possiblePredictionDays: results.length,
    tune: score(results.filter((r) => r.date < split)),
    evaluation: score(results.filter((r) => r.date >= split)),
    offsetCommon: score(
      results.filter((r) => r.date >= split && r.errors.offsetA != null),
    ),
  };
}

try {
  const input = JSON.parse(readFileSync(process.argv[2], "utf8"));
  console.log(
    JSON.stringify(replay(input, { split: process.argv[3] }), null, 2),
  );
} catch {
  console.error(
    "node scripts/backtest-opening-anchor.js private/history.json [評価開始日]",
  );
  process.exitCode = 1;
}
