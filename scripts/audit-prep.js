import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { forecast, isPrepCandidate } from "../apps/worker/src/forecast.js";
import { timingCandidate, tuning } from "../apps/worker/src/tuning.js";
import { buildForecastData, serviceDate } from "./forecast-data.js";

const minuteMs = 60_000;
const midnight = (date) => Date.parse(date + "T00:00:00+09:00");
const shop = "menya6tousei";
const caller = "oyobidashi6star";
const visibleAt = (p) => Math.max(p.ms, p.firstSeenAt ?? p.ms);
const usableAt = (p) => Math.max(visibleAt(p), p.analyzedAt ?? p.ms);
const asMinute = (at, date) => Math.floor((at - midnight(date)) / minuteMs);
const signal =
  /準備(?:中|を?し(?:ます|て|始|だ)|を?開始|なう|完了)|じゅんび(?:ちゅう|中|します)|仕込(?:み|んで|む)|しこみ|しこんで|仕入れ中|製麺中/;
const inProgress =
  /準備中|じゅんびちゅう|仕込(?:み中|んでい(?:る|ます)|んでます)|しこみちゅう|仕入れ中|製麺中/;
const onset =
  /(?:仕込み|しこみ|準備|じゅんび|製麺)(?:を|は)?(?:開始(?:しました|した)|(?:始|はじ)め(?:ました|た)|に取りかか(?:ります|りました))/;
const completion =
  /準備(?:が)?(?:完了|終了|終わ(?:った|りました))|仕込(?:みが?)?(?:完了|終了|終わ(?:った|りました))|製麺(?:完了|終了)/;
const alternative =
  /麺を打(?:ち始め|ってい(?:る|ます))|麺打ち(?:中|開始)|スープを炊(?:き始め|いてい(?:る|ます))|スープ炊き(?:中|開始)|スープ仕立て中/;
const plan =
  /準備を?します|仕込(?:みます|む)|しこみます|(?:[0-9]{1,2}(?::[0-5][0-9]|時(?:半|[0-5]?[0-9]分)?))\s*(?:くらい|頃|ごろ)?\s*(?:から|より|[〜~])\s*(?:準備|仕込|じゅんび|しこみ|製麺)/;
const outOfScope = /^(?:@|RT |昨日)|催事|出店|通販|宅麺/;
const anotherDay = /明日|あした|明後日|昨日|先日|次回|今度|週末/;
const stop =
  /完売|終了|おしまい|キャンセル|お休み|休業|店休|休みます|中止|中断|延期/;

function quantiles(values) {
  if (!values.length) return { n: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const q = (x) => sorted[Math.ceil(x * sorted.length) - 1];
  return { n: sorted.length, p10: q(0.1), median: q(0.5), p90: q(0.9) };
}

function firstA(day) {
  const calls = day.calls.filter((call) => call.block === "A");
  return calls.length === 1 ? calls[0].minute : null;
}

function coverage(rows) {
  const count = (pass) => rows.filter(pass).length;
  const withA = rows.filter(({ a }) => a != null);
  return {
    days: rows.length,
    openingLabel: count(({ actual }) => actual?.start != null),
    openingAnnouncementOnly: count(
      ({ actual }) =>
        actual?.start != null && actual.openEvidence === "announcement",
    ),
    signupLabel: count(({ actual }) => actual?.signup != null),
    signupPublication: count(
      ({ actual }) => actual?.signupEvidence === "publication",
    ),
    operationEvidence: count(
      ({ actual }) => actual?.openEvidence === "operation",
    ),
    finalSessionA: withA.length,
    preA: count(({ a, minute }) => a != null && minute < a),
    startStillUnknown: count(
      ({ forecastDay }) =>
        forecastDay.estimatedStart || forecastDay.start == null,
    ),
    activePrep: count(({ context }) => context?.prep != null),
    prepAndPreA: count(
      ({ a, minute, context }) =>
        a != null && minute < a && context?.prep != null,
    ),
    prepAndPreAWithUnannouncedFutureOpening: count(
      ({ a, minute, context, actual, forecastDay }) =>
        a != null &&
        minute < a &&
        context?.prep != null &&
        actual?.start > minute &&
        (forecastDay.estimatedStart || forecastDay.start == null),
    ),
    prepAndPreAWithUnannouncedFutureSignup: count(
      ({ a, minute, context, actual }) =>
        a != null &&
        minute < a &&
        context?.prep != null &&
        context.wantsSignup &&
        actual?.signup > minute,
    ),
    prepToAnnouncedOpening: quantiles(
      rows.flatMap(({ actual, minute }) =>
        actual?.start > minute ? [actual.start - minute] : [],
      ),
    ),
    announcementAfterPrepWindow: count(
      ({ actual, minute }) => actual?.start - minute > tuning.prepWindowMinutes,
    ),
    announcementAtOrBeforePrep: count(
      ({ actual, minute }) => actual?.start != null && actual.start <= minute,
    ),
    prepToA: quantiles(withA.map(({ a, minute }) => a - minute)),
  };
}

export function auditPrep(input, split = "2026-10-01") {
  const { posts, days } = buildForecastData(input);
  const daily = new Map(days.map((d) => [d.date, d]));
  const shopPosts = posts.filter((p) => p.account === shop);
  const feeds = [shopPosts, posts.filter((p) => p.account === caller)];
  const snapshot = (date, at) => {
    const visible = feeds.flatMap((feed, index) =>
      feed
        .filter((p) => visibleAt(p) <= at)
        .slice(index ? -90 : -260)
        .map((p) =>
          p.hints && usableAt(p) > at ? { ...p, hints: undefined } : p,
        ),
    );
    let context;
    const [forecastDay] = forecast(visible, new Date(at), {
      timingModel: timingCandidate,
      onTimingFeatures(dateAtForecast, details, _history, afterMorning) {
        if (dateAtForecast === date) context = { ...details, afterMorning };
      },
    });
    return { context, forecastDay };
  };
  const first = new Map();
  for (const p of shopPosts) {
    const visible = visibleAt(p);
    const at = isPrepCandidate(p.text)
      ? visible
      : p.hints?.preparing === true
        ? usableAt(p)
        : null;
    const date = serviceDate(p.ms);
    if (
      at == null ||
      serviceDate(at) !== date ||
      asMinute(at, date) < 720 ||
      (p.hints?.preparing === false && usableAt(p) <= at)
    )
      continue;
    first.set(date, Math.min(at, first.get(date) ?? Infinity));
  }
  const cohorts = [];
  for (const [date, at] of first) {
    const actual = daily.get(date);
    const minute = asMinute(at, date);
    cohorts.push({
      date,
      minute,
      actual,
      ...snapshot(date, at),
      a: actual ? firstA(actual) : null,
    });
  }
  const matchedA = days.filter((d) => firstA(d) != null);
  const pairedA = matchedA.filter((d) => d.start != null);
  const fixed = matchedA.flatMap((actual) => {
    const a = firstA(actual);
    return [12, 18, 21, 24, 27].flatMap((hour) => {
      const minute = hour * 60;
      if (minute >= a) return [];
      return [
        {
          minute,
          hour,
          actual,
          a,
          ...snapshot(actual.date, midnight(actual.date) + minute * minuteMs),
        },
      ];
    });
  });
  const classify = (pattern) => {
    const rows = shopPosts
      .filter((p) => pattern.test(p.text.normalize("NFKC")))
      .map((p) => {
        const date = serviceDate(p.ms);
        const d = daily.get(date);
        return {
          rule: isPrepCandidate(p.text),
          date,
          body: p.text.normalize("NFKC").trim(),
          beforeStart: d?.start != null && asMinute(p.ms, date) < d.start,
          a: d ? firstA(d) : null,
          minute: asMinute(p.ms, date),
        };
      });
    const missed = rows.filter((row) => !row.rule);
    const priorOtherDay = (row) =>
      outOfScope.test(row.body) || anotherDay.test(row.body);
    return {
      posts: rows.length,
      recognized: rows.length - missed.length,
      missedBeforeAnnouncedStart: missed.filter((row) => row.beforeStart)
        .length,
      missedBeforeA: missed.filter((row) => row.a != null && row.minute < row.a)
        .length,
      missedOtherDayOrScope: missed.filter(priorOtherDay).length,
      missedBeforeStartWithoutEarlierSignal: missed.filter(
        (row) =>
          row.beforeStart &&
          !priorOtherDay(row) &&
          (first.get(row.date) == null ||
            row.minute < asMinute(first.get(row.date), row.date)),
      ).length,
    };
  };
  const localOnly = shopPosts.filter((post) => {
    const body = post.text.normalize("NFKC").trim();
    return (
      !isPrepCandidate(body) &&
      !outOfScope.test(body) &&
      !anotherDay.test(body) &&
      !stop.test(body) &&
      body.split(/[。!\n]/).some(isPrepCandidate)
    );
  });
  return {
    prepOrigin: {
      all: coverage(cohorts),
      evaluation: coverage(cohorts.filter(({ date }) => date >= split)),
    },
    openingAOverlap: {
      finalSessionA: matchedA.length,
      pairedAnnouncement: pairedA.length,
      exactlySameMinute: pairedA.filter((d) => firstA(d) === d.start).length,
      within15Minutes: pairedA.filter(
        (d) => Math.abs(firstA(d) - d.start) <= 15,
      ).length,
      within60Minutes: pairedA.filter(
        (d) => Math.abs(firstA(d) - d.start) <= 60,
      ).length,
      callMinusAnnounced: quantiles(pairedA.map((d) => firstA(d) - d.start)),
    },
    fixedPreA: Object.fromEntries(
      [
        ["all", fixed],
        ["evaluation", fixed.filter(({ actual }) => actual.date >= split)],
      ].map(([key, rows]) => [
        key,
        {
          snapshots: rows.length,
          days: new Set(rows.map(({ actual }) => actual.date)).size,
          horizons: Object.fromEntries(
            [12, 18, 21, 24, 27].map((hour) => {
              const subset = rows.filter((row) => row.hour === hour);
              return [
                hour,
                {
                  snapshots: subset.length,
                  quietOpening: subset.filter(
                    ({ context, actual, minute, forecastDay }) =>
                      forecastDay.status === "unknown" &&
                      context &&
                      !context.afterMorning &&
                      context?.prep == null &&
                      context?.signup == null &&
                      (forecastDay.estimatedStart ||
                        forecastDay.start == null) &&
                      actual.start > minute,
                  ).length,
                  prepOpening: subset.filter(
                    ({ context, actual, minute, forecastDay }) =>
                      context?.prep != null &&
                      (forecastDay.estimatedStart ||
                        forecastDay.start == null) &&
                      actual.start > minute,
                  ).length,
                },
              ];
            }),
          ),
        },
      ]),
    ),
    phrasing: {
      regexCandidate: classify(signal),
      inProgress: classify(inProgress),
      distinctOnset: classify(onset),
      completion: classify(completion),
      potentialAlternative: classify(alternative),
      futurePlan: classify(plan),
      localClauseOnly: {
        posts: localOnly.length,
        beforeAnnouncedStartWithoutEarlierSignal: localOnly.filter((post) => {
          const date = serviceDate(post.ms);
          const day = daily.get(date);
          return (
            day?.start > asMinute(post.ms, date) &&
            post.ms < (first.get(date) ?? Infinity)
          );
        }).length,
        negativeWording: localOnly.filter((post) =>
          /じゃない|ではない|しない|ていません|しません|ません|ないです|無し|なし/.test(
            post.text,
          ),
        ).length,
        restrictiveWording: localOnly.filter((post) =>
          /だけ|のみ/.test(post.text),
        ).length,
      },
    },
    prepWindowMinutes: tuning.prepWindowMinutes,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  try {
    const [path, date, extra] = process.argv.slice(2);
    if (!path || extra)
      throw Error(
        "node scripts/audit-prep.js private/history.json [評価開始日]",
      );
    console.log(
      JSON.stringify(
        auditPrep(JSON.parse(readFileSync(path, "utf8")), date),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "JSON 形式を確認してください"
        : error.message,
    );
    process.exitCode = 1;
  }
