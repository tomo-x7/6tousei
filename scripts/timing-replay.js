import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { forecast, isPrepCandidate } from "../apps/worker/src/forecast.js";
import { timingCandidate, tuning } from "../apps/worker/src/tuning.js";
import { buildForecastData, serviceDate } from "./forecast-data.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const evening = tuning.eveningHour * 60;
const visibleAt = (p) => Math.max(p.ms, p.firstSeenAt ?? p.ms);
const hintsAt = (p) => Math.max(visibleAt(p), p.analyzedAt ?? p.ms);
const midnight = (date) => Date.parse(date + "T00:00:00+09:00");
const accounts = ["menya6tousei", "oyobidashi6star"];
const originHours = [9, 12, 15, 18, 21, 23];

function snapshotEligible(actual, value, context, elapsed, includePastTargets) {
  return (
    actual.open &&
    (includePastTargets || actual.start == null || actual.start > elapsed) &&
    (context.open == null ||
      actual.start == null ||
      context.open >= evening === actual.start >= evening) &&
    value.status !== "closed" &&
    value.status !== "ended"
  );
}

export function timingReplay(
  input,
  labels,
  fixedHours = originHours,
  {
    useCallOpening = false,
    prepOffsets = [0],
    includePastTargets = false,
  } = {},
) {
  const lastPost = input.reduce(
    (latest, p) => Math.max(latest, Date.parse(p.createdAt)),
    0,
  );
  const data = buildForecastData(input, { labels, now: new Date(lastPost) });
  // A delayed historical post can revise the parsed day. Until its receipt we
  // cannot train on the final label from the full archive.
  const labelAvailability = new Map();
  let cursor = 0;
  let received = 0;
  for (const observedAt of [
    ...new Set(data.days.map((d) => d.observedAt).filter((at) => at != null)),
  ].sort((a, b) => a - b)) {
    while (cursor < data.posts.length && data.posts[cursor].ms <= observedAt) {
      received = Math.max(received, visibleAt(data.posts[cursor++]));
    }
    labelAvailability.set(observedAt, Math.max(observedAt, received));
  }
  const targets = new Map(
    data.days
      .filter((d) => d.open && (d.start != null || d.signup != null))
      .map((d) => [d.date, d]),
  );
  const origins = new Map();
  const addOrigin = (ms, phase) => {
    const phases = origins.get(ms) ?? new Set();
    phases.add(phase);
    origins.set(ms, phases);
  };
  for (const date of targets.keys()) {
    const at = midnight(date);
    for (const hour of fixedHours) addOrigin(at + hour * HOUR, "fixed");
    for (let offset = 1; offset <= 6; offset++)
      addOrigin(at - offset * DAY + 12 * HOUR, "future");
  }
  const prepDays = new Map();
  for (const p of data.posts) {
    if (p.account !== accounts[0]) continue;
    const date = serviceDate(p.ms);
    const prepOrigin = isPrepCandidate(p.text)
      ? visibleAt(p)
      : p.hints?.preparing === true
        ? hintsAt(p)
        : null;
    if (
      prepOrigin == null ||
      !targets.has(date) ||
      serviceDate(prepOrigin) !== date ||
      (p.hints?.preparing === false && hintsAt(p) <= prepOrigin)
    )
      continue;
    prepDays.set(date, Math.min(prepOrigin, prepDays.get(date) ?? Infinity));
  }
  for (const at of prepDays.values()) {
    for (const offset of prepOffsets) {
      const shifted = at + offset * 60_000;
      if (serviceDate(shifted) === serviceDate(at))
        addOrigin(shifted, "prepEvent");
    }
  }

  const feeds = accounts.map((account) =>
    data.posts.filter((p) => p.account === account),
  );
  const rows = [];
  for (const [at, phases] of [...origins].sort(([a], [b]) => a - b)) {
    const visible = feeds.flatMap((feed, idx) =>
      feed
        .filter((p) => visibleAt(p) <= at)
        .slice(idx ? -90 : -260)
        .map((p) =>
          p.hints && hintsAt(p) > at ? { ...p, hints: undefined } : p,
        ),
    );
    const parsed = new Map();
    const forecastDays = forecast(visible, new Date(at), {
      timingModel: timingCandidate,
      useCallOpening,
      onTimingFeatures(
        date,
        { day, minute, open, signup, prep, prepByRules, prepSeen, wantsSignup },
        history,
        afterMorning,
      ) {
        // The private intermediate omits text, IDs, links, and user data.
        const past = history
          .filter(([, d]) => d.status !== "closed")
          .map(([day, d]) => [day, d.start, d.signup, d.preparing ?? null]);
        parsed.set(date, {
          day,
          minute,
          open,
          signup,
          prep,
          prepByRules,
          prepSeen,
          wantsSignup,
          past,
          afterMorning,
        });
      },
    });
    for (const [horizon, value] of forecastDays.entries()) {
      if (
        horizon
          ? !phases.has("future")
          : !(phases.has("fixed") || phases.has("prepEvent"))
      )
        continue;
      const actual = targets.get(value.date);
      const context = parsed.get(value.date);
      const elapsed = (at - midnight(value.date)) / 60_000;
      if (
        !actual ||
        !context ||
        !snapshotEligible(actual, value, context, elapsed, includePastTargets)
      )
        continue;
      const timing = {
        start: context.open == null ? actual.start : null,
        signup:
          context.wantsSignup &&
          actual.signup != null &&
          (includePastTargets || actual.signup > elapsed)
            ? actual.signup
            : null,
      };
      if (timing.start == null && timing.signup == null) continue;
      const state =
        context.open != null || context.signup != null
          ? "landmark"
          : context.prep != null
            ? "prep"
            : value.status === "open"
              ? "announced"
              : "unannounced";
      const firstCalls = actual.calls.filter(({ block }) => block === "A");
      rows.push({
        targetDay: context.day,
        originDay: context.day - horizon,
        at,
        observedAt: labelAvailability.get(actual.observedAt) ?? null,
        horizon,
        state,
        originType: horizon
          ? "future"
          : phases.has("fixed")
            ? "fixed"
            : "prepEvent",
        time: context.minute,
        open: context.open,
        signup: context.signup,
        prep: context.prep,
        prepByRules: context.prepByRules ?? false,
        prepSeen: !horizon && (prepDays.get(value.date) ?? Infinity) <= at,
        observedPrep: context.prepSeen ?? false,
        hasA: value.calls.some(({ block }) => block === "A"),
        hasCalls: value.calls.length > 0,
        wantsSignup: context.wantsSignup,
        sameDayShopPost: visible.some(
          (p) =>
            p.account === accounts[0] && serviceDate(p.ms) === serviceDate(at),
        ),
        afterMorning: context.afterMorning,
        labels: timing,
        baseline: { start: value.start, signup: value.signup },
        evidence: {
          open: actual.openEvidence,
          start: actual.startEvidence,
          signup: actual.signupEvidence,
          startApproximate:
            actual.start != null && actual.startEvidence !== "manual",
          referenceFirstA:
            firstCalls.length === 1 ? firstCalls[0].minute : null,
        },
        past: context.past,
      });
    }
  }
  return {
    useCallOpening,
    rows,
    outcomes: [...targets.values()].map((d) => ({
      day: midnight(d.date) / DAY + 9 / 24,
      observedAt: labelAvailability.get(d.observedAt) ?? null,
      start: d.start,
      signup: d.signup,
    })),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  const prePrep = args.includes("--pre-prep");
  const [input, output, labels] = args.filter((arg) => !arg.startsWith("--"));
  if (!input || !output) {
    console.error(
      "node scripts/timing-replay.js HISTORY.json PRIVATE_REPLAY.json [LABELS.json] [--hourly|--pre-prep]",
    );
    process.exitCode = 1;
  } else {
    const read = (path) => JSON.parse(readFileSync(path, "utf8"));
    const replay = timingReplay(
      read(input),
      labels ? read(labels) : undefined,
      prePrep
        ? [8, 10, 12, 14, 16, 18, 19, 20, 21, 22, 23, 24, 25]
        : args.includes("--hourly")
          ? [18, 19, 20, 21, 22, 23, 24, 25]
          : undefined,
      { useCallOpening: prePrep },
    );
    writeFileSync(output, JSON.stringify(replay), { mode: 0o600 });
    console.log(
      JSON.stringify({
        snapshots: replay.rows.length,
        observedDays: replay.outcomes.length,
      }),
    );
  }
}
