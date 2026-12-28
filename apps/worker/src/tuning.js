// 変更時は docs/tuning.md の検証手順・変更記録も更新する。
export const modelName = (useAI, usePostEvents = false) =>
  useAI ? (usePostEvents ? "v12-ai-events" : "v12-ai") : "v9-rules";

export const tuning = Object.freeze({
  rolloverHour: 6,
  historyDays: 56,
  weekdaySamples: 3,
  likelyScore: 65,
  unlikelyBelow: 40,
  priorPerOutcome: 2,
  eveningHour: 17,
  correctionWindowMinutes: 60,
  signupLead: 40,
  prepSignupMinutes: 15,
  prepStartMinutes: 50,
  prepWindowMinutes: 240,
  prepWeight: 0.35,
  aiPrepWeight: 0.2,
  photoPrepBoost: 5,
  roundMinutes: 5,
});

// Fitted on the pre-October 2026 replay. Reproduce with scripts/backtest-open.js.
export const todayOpenModel = Object.freeze({
  family: "events",
  evidence: [
    { prep: -0.89948, activity: -0.89948, quiet: 0.03661 },
    { prep: 0.19913, activity: 1.4031, quiet: -0.36886 },
    { prep: 0.48681, activity: 1.17996, quiet: -0.6118 },
    { prep: 0.89228, activity: 1.17996, quiet: -1.65326 },
    { prep: -0.20634, activity: 0.89228, quiet: -3.7327 },
    { prep: -0.89948, activity: 0.19913, quiet: -3.7327 },
  ],
});
export const maxOpenFeedAgeMinutes = 45;

// P10/P90 signed opening errors from pre-October preparation episodes.
// Reproduce with scripts/backtest-post-prep.js.
export const prepOpeningRange = Object.freeze({
  earliestPrep: tuning.eveningHour * 60,
  lowerOffset: -45,
  upperOffset: 60,
});

export const beforePrepDistribution = Object.freeze({
  maxAge: tuning.historyDays,
  halfLife: 21,
  weekdayWeight: 1.5,
  smoothing: 30,
  pastHalfLife: 120,
  minDays: 5,
});

export const timingCandidate = Object.freeze({
  time: Object.freeze({
    maxAge: tuning.historyDays,
    halfLife: 21,
    weekdayWeight: 1.5,
    clockScale: 100,
    otherSessionWeight: 0.2,
    minAnalogs: 2,
    minSamples: 2,
    minSurviving: 2,
    analogMix: 0.75,
    clock: true,
    sessionByClock: true,
  }),
  menu: Object.freeze({
    maxAge: tuning.historyDays,
    halfLife: 14,
    weekdayWeight: 2,
    minSamples: 3,
  }),
});
