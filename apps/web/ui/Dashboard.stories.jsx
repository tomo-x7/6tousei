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
  },
  {
    account: "oyobidashi6star",
    success: new Date(now).toISOString(),
    provider: "fx",
  },
];

const data = {
  days,
  sources,
  reports: [{ date: "2026-06-11", block: "C", minute: 19 * 60 + 20 }],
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
