// 変更時は docs/tuning.md の検証手順・変更記録も更新する。
export const tuning = Object.freeze({
  rolloverHour: 6,
  historyDays: 56,
  weekdaySamples: 3,
  likelyScore: 65,
  unlikelyBelow: 40,
  priorPerOutcome: 2,
  eveningHour: 17,
  signupLead: 40,
  roundMinutes: 5,
})
