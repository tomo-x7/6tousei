import { Dashboard } from "./Dashboard.jsx";

const now = Date.parse("2026-06-12T17:15:00+09:00");
const days = Array.from({ length: 7 }, (_, offset) => ({
  date: `2026-06-${12 + offset}`,
  status: offset === 0 ? "open" : "unknown",
  outlook: "営業の見込みあり",
  score: offset === 0 ? null : 70 - offset * 3,
  signupStatus: offset === 0 ? "started" : "unknown",
  signup: offset === 0 ? 16 * 60 + 30 : 17 * 60,
  start: 18 * 60,
  end: null,
  estimatedSignup: offset > 0,
  estimatedStart: offset > 0,
  menu: offset === 0 ? "濃厚中華そば" : "",
  calls: offset === 0 ? [{ block: "A", minute: 17 * 60 + 5 }] : [],
  reason:
    offset === 0
      ? "店舗の投稿で営業を確認しました。"
      : "過去の営業傾向からの推定です。",
  links: [],
}));

const sources = [
  {
    account: "menya6tousei",
    success: new Date(now).toISOString(),
    provider: "fx",
    latest: {
      id: "1",
      createdAt: new Date(now - 30 * 60_000).toISOString(),
      text: "本日は18時から営業します。記帳は16時半から。濃厚中華そばをご用意しています。",
    },
  },
  {
    account: "oyobidashi6star",
    success: new Date(now).toISOString(),
    provider: "fx",
    latest: {
      id: "2",
      createdAt: new Date(now - 10 * 60_000).toISOString(),
      text: "A枠のお客様、ご案内できます。",
    },
  },
];

const data = {
  days,
  sources,
  reports: [
    { date: "2026-06-11", block: "D", minute: 19 * 60 + 45 },
    { date: "2026-06-11", block: "C", minute: 19 * 60 + 20 },
    { date: "2026-06-11", block: "B", minute: 18 * 60 + 55 },
  ],
};

export default {
  title: "六等星予報/ダッシュボード",
  component: Dashboard,
  args: {
    data,
    now,
    onRefresh: () => {},
    onReport: async () => {},
    onStatus: async () => {},
  },
};

export const Forecast = { name: "営業予報" };

export const Probability = {
  name: "未告知の推定営業確率",
  args: {
    data: {
      ...data,
      days: [
        {
          ...days[1],
          date: days[0].date,
          openProbability: 71,
          reason: "過去の営業傾向と当日の準備状況からの推定です。",
        },
        ...days.slice(1),
      ],
    },
  },
};

const startDistribution = {
  from: 17 * 60,
  to: 20 * 60,
  samples: 28,
  firstMinute: 6 * 60,
  binMinutes: 60,
  bins: Array.from(
    { length: 24 },
    (_, index) => [0.08, 0.19, 0.37, 0.24, 0.12][index - 10] ?? 0,
  ),
  likelyHours: [{ from: 17 * 60, to: 20 * 60 }],
};

export const TimingDistributions = {
  name: "準備投稿前の時間帯別の見込み",
  args: {
    data: {
      ...data,
      days: [
        {
          ...days[1],
          date: days[0].date,
          timingDistributions: {
            start: startDistribution,
            signup: {
              ...startDistribution,
              from: 16 * 60,
              to: 19 * 60,
              bins: [...startDistribution.bins.slice(1), 0],
              likelyHours: [{ from: 16 * 60, to: 19 * 60 }],
            },
          },
        },
        ...days.slice(1),
      ],
    },
  },
};

export const OpeningWindow = {
  name: "準備投稿後の開店目安",
  args: {
    data: {
      ...data,
      days: [
        {
          ...days[1],
          date: days[0].date,
          startRange: { from: 17 * 60 + 30, to: 19 * 60 },
          reason: "仕込みの投稿と過去の営業傾向からの推定です。",
        },
        ...days.slice(1),
      ],
    },
  },
};

export const Loading = {
  name: "読み込み中",
  args: { data: null, refreshing: true },
};

export const Delayed = {
  name: "投稿の反映遅延",
  args: {
    data: {
      ...data,
      sources: [{ ...sources[0], failures: 1 }, sources[1]],
    },
  },
};

export const Closed = {
  name: "休業",
  args: {
    data: {
      ...data,
      days: [
        {
          ...days[0],
          status: "closed",
          signupStatus: "unknown",
          signup: null,
          start: null,
          menu: "",
          calls: [],
          reason: "店舗の投稿で休業を確認しました。",
        },
        ...days.slice(1),
      ],
      reports: [],
    },
  },
};
