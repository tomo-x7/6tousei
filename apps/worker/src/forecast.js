import {
  beforePrepDistribution,
  prepOpeningRange,
  tuning as t,
} from "./tuning.js";
import { predictOpen } from "./open-model.js";
import { predictTiming } from "./timing-model.js";
import { eligibleBeforePrep, timingDistribution } from "./prep-distribution.js";

const DAY = 86400000;
const JST = 9 * 3600000;
const boundary = t.rolloverHour * 60;
const iso = (day) => new Date(day * DAY).toISOString().slice(0, 10);
const dayAt = (ms) => Math.floor((ms + JST - boundary * 60000) / DAY);

function dateFor(text, ms) {
  const calendar = Math.floor((ms + JST) / DAY);
  const match = text.match(/(?:^|[^\d])([01]?\d)(?:\/|月)([0-3]?\d)(?!\d)/);
  if (match) {
    // 年末年始には投稿日に最も近い同月日を使用。
    const year = new Date(ms + JST).getUTCFullYear();
    const candidates = [year - 1, year, year + 1]
      .map((y) => new Date(Date.UTC(y, match[1] - 1, +match[2])))
      .filter(
        (d) =>
          d.getUTCMonth() === +match[1] - 1 && d.getUTCDate() === +match[2],
      )
      .map((d) => d.getTime() / DAY);
    const [closest] = candidates.sort(
      (a, b) => Math.abs(calendar - a) - Math.abs(calendar - b),
    );
    if (closest != null) return closest;
  }
  if (/明後日/.test(text)) return calendar + 2;
  if (/明日|あした/.test(text)) return calendar + 1;
  return dayAt(ms);
}

const time =
  "(?<![0-9])(?:(午前|午後)\\s*)?([0-9]{1,2})(?::([0-5][0-9])(?![0-9])|時(?:([0-5]?[0-9])分|(半))?)(?:\\s*(くらい|頃|ごろ|前後))?";
const timeGroups = 6;
const hours = new RegExp(
  "(?:^|[^0-9])" +
    time +
    "\\s*(?:[〜~-]|から|より|開店|オープン|営業開始)\\s*(?:(?:翌(?:日)?\\s*)?" +
    time +
    ")?",
);
const bookingTime = new RegExp(
  time + "\\s*(?:から|より|[〜~])?\\s*(?:記帳|きちょう)",
);
const bookingAfter = new RegExp(
  "(?:記帳開始|きちょうかいし)(?:予定)?[: は]*" + time,
);
const namedStart = new RegExp(
  "(?:開店|オープン|営業開始)(?:予定)?[: は]*" + time,
);
function minuteOf(match, offset) {
  const period = match[offset];
  const h = +match[offset + 1];
  if (!(h < 36) || (period && (h < 1 || h > 12))) return null;
  return (
    (period ? (h % 12) + (period === "午後" ? 12 : 0) : h) * 60 +
    Number(
      match[offset + 2] ?? match[offset + 3] ?? (match[offset + 4] ? 30 : 0),
    )
  );
}

function extractMenu(text) {
  return text
    .split(/\n|[。!]/)
    .map((line) =>
      line
        .replace(hours, " ")
        .replace(/\d+月\d+日|\d+\/\d+|メニュー[: ]*|準備中|本日は/g, "")
        .trim(),
    )
    .filter(
      (line) =>
        /らーめん|ラーメン|そば|蕎麦|つけ麺|つけめん|まぜ麺|まぜめん|こってり|油麺|タンメン|ブラック|ブルドック/.test(
          line,
        ) && !/完売|終了|お休み|なし|休止|予定なし|中止|中断|残り/.test(line),
    )
    .join("・")
    .slice(0, 90);
}

function empty() {
  return {
    status: "unknown",
    start: null,
    signup: null,
    end: null,
    signupStatus: "unknown",
    menu: "",
    calls: [],
    links: [],
  };
}

const prepPhrase = /準備|じゅんび|仕込|しこみ|しこんで|仕入れ中|製麺中/;
const negative =
  /じゃない|ではない|しない|ていません|なし|終わ|終え|終り|済み|片付|中ではなく|出来ない|やらない|してない|していない|しません|ません|無し|ないです|できない|中止|中断|終了|おしまい|完売|キャンセル|お休み|休業|店休|休みます|だけ|のみ|断念|未定|見送り|やめ|無理|できず|延期|やりません|[?？]/;
const activePrep =
  /準備(?:中|を?し(?:ます|て|始|だ)|を?開始|なう|完了)|じゅんび(?:ちゅう|中|します)|仕込(?:み|んで|む)|しこみ|しこんで|仕入れ中|製麺中/;

const prepTime = new RegExp(
  time + "\\s*(?:から|より|[〜~])\\s*(?=準備|仕込|じゅんび|しこみ|製麺)",
);

const anotherDay = /明日|あした|明後日|昨日|先日|次回|今度|週末/;
const irrelevant = /^(?:@|RT |昨日)|催事|出店|通販|宅麺/;
const singleCall =
  /(?:^|[^a-z])([a-z])\s*(?:の\s*)?(?:方|かた|ブロック)(?:\s*(?:も|は))?[\s、,:]*(?:どうぞ|お並び|お越し)/i;
const pairedCall =
  /(?:^|[^a-z])([a-z])\s*[〜~、,・と]\s*([a-z])\s*(?:の\s*)?(?:方|かた|ブロック)(?:\s*(?:も|は))?[\s、,:]*(?:どうぞ|お並び|お越し)/i;

function calledBlocks(text) {
  const pair = text.match(pairedCall);
  if (pair) {
    const first = pair[1].toUpperCase();
    const next = pair[2].toUpperCase();
    if (next.charCodeAt(0) - first.charCodeAt(0) === 1) return [first, next];
  }
  const single = text.match(singleCall);
  return single ? [single[1].toUpperCase()] : [];
}

export function callBlocksAt(text, ms) {
  const body = text.normalize("NFKC").trim();
  return !irrelevant.test(body) && dateFor(body, ms) === dayAt(ms)
    ? calledBlocks(body)
    : [];
}

function sameDayAnnouncement(text) {
  const next = text.search(
    /[。!\n]\s*(?:なお[、,]?\s*)?(?:明後日|明日|あした|昨日|先日)(?=[はの、,\s]|休|営業)/,
  );
  if (next < 0) return text;
  const first = text.slice(0, next);
  const current =
    /(?:^|[。!\n])\s*(?:本日|今日|きょう|今夜)(?:は|の営業|[、 ,:]|\s)/;
  return current.test(first) ? first : text;
}
export function isPrepCandidate(text) {
  if (typeof text !== "string") return false;
  const body = text.normalize("NFKC").trim();
  return (
    activePrep.test(body) &&
    !negative.test(body) &&
    !irrelevant.test(body) &&
    !anotherDay.test(body)
  );
}

function hintedMinute(value) {
  if (typeof value !== "string" || !/^[0-2]\d:[0-5]\d$/.test(value))
    return null;
  const minute = +value.slice(0, 2) * 60 + +value.slice(3);
  return minute < boundary ? minute + 1440 : minute;
}

const clock = new RegExp(time, "g");
const revision =
  /訂正|修正|変更|間違(?:い|え)|ずらし|遅れ|にします|じゃなく|ではなく|→/;
const otherSubject =
  /記帳|きちょう|ラストオーダー|閉店|仕込|準備|提供終了|中止|休業|完売|取り消|変更なし|変更しません|[?？]/;

// A single replacement time, or a clearly marked old → new pair.
function replacement(body, start, ai) {
  const matches = [...body.matchAll(clock)];
  const times = matches
    .map((m) => minuteOf(m, 1))
    .map((m) => (m !== null && m < boundary ? m + 1440 : m));
  if (!revision.test(body)) return ai != null && times.includes(ai) ? ai : null;
  if (times.length === 1) return times[0];
  if (
    times.length === 2 &&
    times[0] === start &&
    /→|じゃなく|ではなく|から/.test(
      body.slice(matches[0].index, matches[1].index),
    )
  )
    return times[1];
  const range = body.match(hours);
  return range &&
    minuteOf(range, 1) === times[0] &&
    minuteOf(range, 1 + timeGroups) !== null
    ? times[0]
    : null;
}

// Only reconcile a conflicting date when the same evening's signup and a
// subsequent correction are both available at prediction time.
function correctedTonight(sorted, index, current, text, range, useAI) {
  if (
    !range ||
    anotherDay.test(text) ||
    current?.status !== "open" ||
    current.signup == null ||
    current.signupStatus !== "started" ||
    current.signup < t.eveningHour * 60 ||
    current.start != null
  )
    return null;
  const { ms, id } = sorted[index];
  const day = dayAt(ms);
  const minute = Math.floor((ms + JST - day * DAY) / 60000);
  const start = minuteOf(range, 1);
  const end = minuteOf(range, 1 + timeGroups);
  const window = t.correctionWindowMinutes;
  if (
    start == null ||
    end == null ||
    end >= start ||
    current.signup > minute ||
    start < minute ||
    start - minute > window
  )
    return null;
  for (let i = index + 1; i < sorted.length; i++) {
    const next = sorted[i];
    if (next.ms - ms > window * 60000 || dayAt(next.ms) !== day) break;
    if (next.account !== "menya6tousei" || next.id === id || !next.text)
      continue;
    const body = next.text.normalize("NFKC").trim();
    if (irrelevant.test(body)) continue;
    if (
      anotherDay.test(body) ||
      dateFor(body, next.ms) !== day ||
      /おしまい|完売|営業終了|休業|臨時休|中止/.test(body)
    )
      break;
    if (otherSubject.test(body)) continue;
    if (
      /日付|日にち/.test(body) &&
      /本日|今日|今夜/.test(body) &&
      revision.test(body) &&
      !new RegExp(time).test(body)
    )
      return { post: next, start };
    const ai =
      useAI && next.hints?.correctsId === id
        ? hintedMinute(next.hints.start)
        : null;
    const corrected = replacement(body, start, ai);
    if (corrected != null && Math.abs(corrected - start) <= window)
      return { post: next, start: corrected };
    if (hours.test(body) || namedStart.test(body)) break;
  }
  return null;
}

function eventTimestamp(value) {
  return typeof value === "number" ? value : Date.parse(value);
}

function visiblePostEvents(post, now) {
  if (!Array.isArray(post.hints?.events)) return [];
  const analyzed = eventTimestamp(post.analyzedAt);
  const seen = eventTimestamp(post.firstSeenAt);
  if (
    !Number.isFinite(analyzed) ||
    analyzed < post.ms ||
    analyzed > now ||
    (Number.isFinite(seen) && seen > now)
  )
    return [];
  return post.hints.events;
}

function matchingEvent(events, kind) {
  let match = null;
  for (const event of events) {
    if (event.kind !== kind) continue;
    if (match) return null;
    match = event;
  }
  return match;
}

function eventMinute(event) {
  const minute = event?.minute;
  return Number.isInteger(minute) &&
    minute >= boundary &&
    minute < 1440 + boundary
    ? minute
    : null;
}

function eventSignup(events) {
  const candidates = [
    ["signup_start", "started"],
    ["signup_end", "closed"],
    ["signup_free", "free"],
  ].filter(([kind]) => {
    const event = matchingEvent(events, kind);
    return (
      event &&
      (kind !== "signup_start" ||
        eventMinute(event) !== null ||
        /(?:受付|記帳|きちょう)(?:を|は)?(?:開始|始め|中)/.test(event.evidence))
    );
  });
  return candidates.length === 1 ? candidates[0][1] : null;
}

function eventBlocks(event) {
  const blocks = event?.blocks;
  if (
    !Array.isArray(blocks) ||
    blocks.length === 0 ||
    blocks.length > 2 ||
    blocks.some((block) => typeof block !== "string" || !/^[A-Z]$/.test(block))
  )
    return [];
  return blocks.length === 1 ||
    blocks[1].charCodeAt(0) - blocks[0].charCodeAt(0) === 1
    ? blocks
    : [];
}

// Isolate a same-day opening from a date mentioned in a non-operational line.
function typedOpeningScope(text, events, ms) {
  if (dateFor(text, ms) === dayAt(ms)) return text;
  const event = matchingEvent(events, "opening");
  const clause = event?.evidence.normalize("NFKC").trim();
  if (
    !clause ||
    !/(?:本日|今日|きょう|今夜)/.test(clause) ||
    dateFor(clause, ms) !== dayAt(ms) ||
    negative.test(clause)
  )
    return text;
  const operation = /営業|開店|オープン|閉店|記帳|きちょう|店休|休業|休み|完売/;
  const before = text.indexOf(clause);
  if (
    before < 0 ||
    operation.test(text.slice(0, before) + text.slice(before + clause.length))
  )
    return text;
  const match = clause.match(namedStart) ?? clause.match(hours);
  const minute = match ? minuteOf(match, 1) : null;
  return minute != null &&
    eventMinute(event) === (minute < boundary ? minute + 1440 : minute)
    ? clause
    : text;
}

function observations(
  posts,
  now,
  { usePrep, useAI, usePostEvents = false, oldest, evidence },
) {
  const days = new Map();
  const replacements = new Map();
  const seen = new Set();
  const sorted = posts
    .map((p) => ({ ...p, ms: Date.parse(p.createdAt) }))
    .filter((p) => p.ms <= now && dayAt(p.ms) >= oldest)
    .sort((a, b) => a.ms - b.ms);
  for (const [index, post] of sorted.entries()) {
    const { account, id, text: body, ms, hints, firstSeenAt } = post;
    const shop = account === "menya6tousei";
    const photoPrep =
      useAI &&
      usePrep &&
      shop &&
      hints?.photoPrep === true &&
      dayAt(ms) === dayAt(now) &&
      now - ms <= t.prepWindowMinutes * 60000;
    if (
      (!shop && account !== "oyobidashi6star") ||
      seen.has(id) ||
      (!body && !photoPrep)
    )
      continue;
    seen.add(id);
    const normalized = body.normalize("NFKC").trim();
    if (irrelevant.test(normalized)) continue;
    const serviceDay = dayAt(ms);
    const candidates =
      useAI && usePostEvents
        ? visiblePostEvents(post, now).filter(
            (event) =>
              event?.serviceDate === iso(serviceDay) &&
              typeof event.evidence === "string" &&
              event.evidence.trim() &&
              !anotherDay.test(event.evidence),
          )
        : [];
    const legacyText = shop ? sameDayAnnouncement(normalized) : normalized;
    const text =
      shop && candidates.length
        ? typedOpeningScope(legacyText, candidates, ms)
        : legacyText;
    const events =
      candidates.length && dateFor(text, ms) === serviceDay
        ? candidates.filter((event) =>
            text.includes(event.evidence.normalize("NFKC").trim()),
          )
        : [];
    let day = dateFor(text, ms);
    if (day == null) continue;
    const prepOnly = prepPhrase.test(text) && negative.test(text);
    const booking =
      !prepOnly && (text.match(bookingTime) ?? text.match(bookingAfter));
    // 「19時から仕込み」は開店告知から除く。
    // 「昼1200〜1600くらい」など。単独の価格・数量は時刻に変換しない。
    const scheduleText = text
      .replace(prepTime, " ")
      .replace(
        /(^|[\s昼朝夜])([0-2]?\d)([0-5]\d)\s*[〜~-]\s*([0-2]?\d)([0-5]\d)(?=\s|くらい|頃|$)/,
        "$1$2:$3〜$4:$5",
      );
    const openingText = booking
      ? scheduleText.replace(booking[0], " ")
      : scheduleText;
    const range = shop && !prepOnly && openingText.match(hours);
    if (shop && day === dayAt(ms) + 1) {
      const correction = correctedTonight(
        sorted,
        index,
        days.get(dayAt(ms)),
        text,
        range,
        useAI,
      );
      if (correction) {
        day = dayAt(ms);
        // Apply the new time at the correcting post, preserving the original menu and end.
        replacements.set(correction.post, correction.start);
      }
    }
    const minute = Math.floor((ms + JST - day * DAY) / 60000);
    const times = range || (shop && !prepOnly && openingText.match(namedStart));
    let start = replacements.get(post) ?? (times ? minuteOf(times, 1) : null);
    if (start !== null && start < boundary && day === dayAt(ms)) start += 1440;
    const ruleStop =
      shop &&
      /(?:本日|明日|今日|^)(?:は)?休み|お休み|休業|臨時休|店休|営業(?:は)?(?:しません|中止|なし)/.test(
        text,
      ) &&
      !/休み(?:ません|なし)|休業なし/.test(text);
    const ruleEnded =
      shop &&
      /^(?:本日(?:の営業)?(?:は)?|営業)?(?:おしまい|終了|閉店|完売|売り切れ)/.test(
        text,
      );
    const ruleSignup = /記帳解除|記帳なし|記帳不要/.test(text)
      ? "free"
      : /記帳(?:は|を)?(?:おしまい|終了|締め?切(?:り?ました|り?です|ります|$))/.test(
            text,
          )
        ? "closed"
        : /記帳(?:を)?開始|きちょうかいし|記帳始め|記帳済|記帳中/.test(text) ||
            booking
          ? "started"
          : null;
    const ruleCalls = !shop && day === serviceDay ? calledBlocks(text) : [];
    const ruleMenu = shop && !prepOnly ? extractMenu(text) : "";
    const rulePlan =
      shop && /営業します|営業予定|夜からです|お並び可能/.test(text);
    const eligible =
      shop &&
      day === dayAt(ms) &&
      !negative.test(text) &&
      !anotherDay.test(text);
    const aiEligible = eligible && normalized === text;
    const prev = days.get(day);
    const typed =
      shop && day === serviceDay && !ruleStop && !ruleEnded ? events : [];
    const typedOpening = matchingEvent(typed, "opening");
    const typedCorrection = matchingEvent(typed, "opening_correction");
    const typedSignup =
      typed.length && !anotherDay.test(text) ? eventSignup(typed) : null;
    const signupStatus = ruleSignup ?? typedSignup;
    const typedSignupMinute =
      signupStatus === "started"
        ? eventMinute(matchingEvent(typed, "signup_start"))
        : null;
    const typedClosure =
      !rulePlan &&
      start === null &&
      !ruleSignup &&
      !typedOpening &&
      !typedSignup &&
      !matchingEvent(typed, "ended") &&
      matchingEvent(typed, "closed");
    const typedEnd =
      !rulePlan &&
      start === null &&
      !ruleSignup &&
      !typedOpening &&
      !typedSignup &&
      !matchingEvent(typed, "closed") &&
      prev?.status === "open" &&
      matchingEvent(typed, "ended");
    const stop = ruleStop || Boolean(typedClosure);
    const ended = ruleEnded || Boolean(typedEnd);
    const correctionMinute = eventMinute(typedCorrection);
    const appliedTypedCorrection =
      correctionMinute !== null &&
      !stop &&
      !ended &&
      !ruleSignup &&
      revision.test(typedCorrection.evidence) &&
      !anotherDay.test(text) &&
      prev?.status === "open" &&
      prev.start != null &&
      !prev.calls.length &&
      prev.schedule ===
        `https://x.com/${account}/status/${typedCorrection.correctsId}` &&
      correctionMinute >= Math.max(minute, prev.signup ?? 0) &&
      Math.abs(correctionMinute - prev.start) <= t.correctionWindowMinutes;
    if (appliedTypedCorrection) {
      start = correctionMinute;
    } else if (
      start === null &&
      eligible &&
      !stop &&
      !ended &&
      !typedCorrection &&
      (prev?.start == null || prev.status === "ended") &&
      !prev?.calls.length
    ) {
      const candidate = eventMinute(typedOpening);
      if (candidate !== null && candidate >= (prev?.signup ?? 0))
        start = candidate;
    }
    const planned =
      rulePlan ||
      Boolean(
        eligible &&
        typedOpening &&
        /営業(?:します|いたします|予定)|開店します|オープンします/.test(
          typedOpening.evidence,
        ),
      );
    const typedMenu = eligible ? matchingEvent(typed, "menu")?.menu : null;
    const menu =
      ruleMenu ||
      (typeof typedMenu === "string" ? typedMenu.trim().slice(0, 90) : "");
    const calls =
      ruleCalls.length || shop || day !== serviceDay || negative.test(text)
        ? ruleCalls
        : eventBlocks(matchingEvent(events, "call"));
    const call = calls.length > 0;
    const photo =
      photoPrep && aiEligible && (!prev || prev.status === "unknown");
    // Resolve each post independently. A false verdict is different from a missing verdict.
    const verdict =
      useAI && aiEligible && typeof hints?.preparing === "boolean"
        ? hints.preparing
        : undefined;
    const originalPrep = verdict ?? isPrepCandidate(text);
    const typedPrep =
      eligible &&
      !stop &&
      !ended &&
      Boolean(matchingEvent(typed, "preparation"));
    const preparing = usePrep && eligible && (originalPrep || typedPrep);
    const ai =
      useAI &&
      aiEligible &&
      day === dayAt(now) &&
      now - ms <= t.prepWindowMinutes * 60000 &&
      (hints?.start || hints?.signup || hints?.menu)
        ? hints
        : null;
    const cancelPrep =
      (shop && prepOnly && day === serviceDay && !/準備完了/.test(text)) ||
      Boolean(matchingEvent(typed, "preparation_cancel"));
    if (!(
      stop ||
      ended ||
      planned ||
      preparing ||
      photo ||
      ai ||
      cancelPrep ||
      signupStatus ||
      call ||
      menu ||
      start !== null
    ))
      continue;
    if (evidence) {
      let record = evidence.get(day);
      if (!record) {
        record = { lastPostAt: ms, announcementAt: null, operationAt: null };
        evidence.set(day, record);
      }
      record.lastPostAt = Math.max(record.lastPostAt, ms, firstSeenAt ?? ms);
      if (stop || ended || planned || signupStatus || call || start !== null)
        record.announcementAt ??= ms;
      if (
        minute >= 0 &&
        (ended ||
          call ||
          (shop && /記帳(?:を)?開始しました|記帳済|記帳中/.test(text)))
      )
        record.operationAt ??= ms;
    }
    const fresh =
      planned || start !== null || signupStatus === "started" || preparing;
    const newSession =
      prev &&
      fresh &&
      (prev.status === "ended" ||
        (prev.end != null && (start ?? minute) >= prev.end) ||
        (prev.start != null &&
          prev.start < t.eveningHour * 60 &&
          (start ?? minute) >= t.eveningHour * 60));
    const d =
      !prev ||
      newSession ||
      stop ||
      (prev.status === "closed" && (planned || start !== null || signupStatus))
        ? empty()
        : prev;
    if (newSession && prev.status !== "unknown") d.earlier = prev;
    if (preparing || prev?.prepSeen) d.prepSeen = true;
    days.set(day, d);
    // 呼出が続いても直近の開店告知をリンクから落とさない。
    const link = `https://x.com/${account}/status/${id}`;
    if (start !== null) d.schedule = link;
    d.links = [link, ...d.links.filter((url) => url !== d.schedule)].slice(
      0,
      3,
    );
    if (d.schedule && d.schedule !== link) d.links.push(d.schedule);
    if (stop || ended) {
      d.status = stop ? "closed" : "ended";
      if (ended && minute >= 0) d.end = minute;
      continue;
    }
    if (start !== null || signupStatus || planned || call) d.status = "open";
    if (start !== null) {
      d.start = start;
      if (evidence) d.startApproximate = Boolean(times?.[timeGroups]);
      // 「23:15から23:30に変更」の後者は閉店時刻ではない。
      const end =
        range &&
        !appliedTypedCorrection &&
        (!replacements.has(post) || minuteOf(range, 1) === start)
          ? minuteOf(range, 1 + timeGroups)
          : null;
      if (end !== null) d.end = end < start ? end + 1440 : end;
    }
    if (menu) d.menu = menu;
    if (cancelPrep) {
      delete d.aiPrep;
      delete d.prepByRules;
      delete d.preparing;
      delete d.ai;
      delete d.photoPrep;
    }
    if (photo) d.photoPrep = true;
    if (ai) {
      d.ai ??= {};
      for (const key of ["start", "signup"]) {
        const hint = hintedMinute(ai[key]);
        if (hint !== null) d.ai[key] = hint;
      }
      if (typeof ai.menu === "string" && ai.menu.trim())
        d.ai.menu = ai.menu.trim().slice(0, 90);
    }
    if (
      preparing &&
      !cancelPrep &&
      d.signup === null &&
      (d.start === null || d.start >= minute) &&
      (d.preparing == null || minute - d.preparing > t.prepWindowMinutes)
    ) {
      d.preparing = minute;
      d.aiPrep = verdict === true || (!originalPrep && typedPrep);
      d.prepByRules = !d.aiPrep || isPrepCandidate(text);
    }
    if (signupStatus) {
      d.signupStatus = signupStatus;
      if (booking) {
        d.signup = minuteOf(booking, 1);
        if (d.signup !== null && d.signup < boundary && day === dayAt(ms))
          d.signup += 1440;
        if (evidence) {
          d.signupEvidence = d.signup === null ? null : "announcement";
          d.signupApproximate = Boolean(booking[timeGroups]);
        }
      } else if (signupStatus === "started" && typedSignupMinute !== null) {
        d.signup ??= typedSignupMinute;
      } else if (
        signupStatus === "started" &&
        !/済|記帳中/.test(text) &&
        minute >= 0
      )
        if (d.signup === null) {
          d.signup = minute;
          if (evidence) d.signupEvidence = "publication";
        }
    }
    if (call && minute >= 0)
      for (const block of calls) d.calls.push({ block, minute });
  }
  return days;
}

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  return (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2;
}
function rounded(value) {
  return Math.round(value / t.roundMinutes) * t.roundMinutes;
}
function popularMenu(pool) {
  const counts = new Map();
  for (const d of pool) {
    const name = d.menu.split("・")[0];
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const [menu, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [];
  return {
    name: menu,
    count: count ?? 0,
    total: [...counts.values()].reduce((a, b) => a + b, 0),
    tied: [...counts.values()].filter((n) => n === count).length,
  };
}

// 集計・評価は規則で観測した回に限る。夜の準備だけなら確定した昼の回を残す。
function confirmed(days, today) {
  return [...days]
    .map(([date, d]) => [date, d.status === "unknown" ? d.earlier : d])
    .filter(([date, d]) => date <= today && d && d.status !== "unknown");
}

export function outcomes(posts, now = new Date(), { metadata = false } = {}) {
  const evidence = metadata ? new Map() : undefined;
  const days = observations(posts, +now, {
    usePrep: false,
    useAI: false,
    oldest: -Infinity,
    evidence,
  });
  return confirmed(days, dayAt(+now))
    .sort(([a], [b]) => a - b)
    .map(([day, d]) => {
      const result = {
        date: iso(day),
        open: d.status !== "closed",
        start: d.start,
        signup: d.signup,
        menu: d.menu,
      };
      if (!metadata) return result;
      const { lastPostAt, announcementAt, operationAt } = evidence.get(day);
      return {
        ...result,
        lastPostAt,
        announcementAt,
        operationAt,
        calls: d.calls,
        signupEvidence: d.signupEvidence ?? null,
        startApproximate: d.startApproximate ?? null,
        signupApproximate: d.signupApproximate ?? null,
      };
    });
}

function prepDelay(history, minute, key, fallback) {
  const night = minute >= t.eveningHour * 60;
  const values = [];
  for (const [, d] of history) {
    if (
      d.preparing == null ||
      d[key] == null ||
      d.preparing >= t.eveningHour * 60 !== night
    )
      continue;
    const delta = d[key] - d.preparing;
    if (delta >= 0 && delta <= t.prepWindowMinutes) values.push(delta);
  }
  return {
    delay: values.length ? rounded(median(values)) : fallback,
    n: values.length,
  };
}

export function forecast(
  posts,
  now = new Date(),
  {
    usePrep = true,
    useAI = true,
    usePostEvents = false,
    timingModel = null,
    openModel = null,
    useCallOpening = false,
    showPrepOpeningRange = false,
    showBeforePrepDistribution = false,
    onOpenFeatures,
    onTimingFeatures,
  } = {},
) {
  const today = dayAt(+now);
  const minute = Math.floor((+now + JST - today * DAY) / 60000);
  const days = observations(posts, +now, {
    usePrep,
    useAI,
    oldest: today - t.historyDays,
    usePostEvents,
  });
  const history = confirmed(days, today)
    .filter(
      ([key, d]) =>
        key < today && key >= today - t.historyDays && d.status !== "unknown",
    )
    .sort(([a], [b]) => b - a);
  const menuCache = timingModel?.menu ? new Map() : null;
  const activity = new Set();
  const counts = new Map();
  let recent = 0;
  let gap = 14;
  let observedRate = 0.5;
  if (openModel || onOpenFeatures) {
    const earliest = [Infinity, Infinity];
    for (const post of posts) {
      const account =
        post.account === "menya6tousei"
          ? 0
          : post.account === "oyobidashi6star"
            ? 1
            : -1;
      const ms = Date.parse(post.createdAt);
      if (account < 0 || !Number.isFinite(ms) || ms > +now) continue;
      const date = dayAt(ms);
      earliest[account] = Math.min(earliest[account], date);
      if (today - date <= 28) activity.add(date);
    }
    let silent = 0;
    let closures = 0;
    for (
      let past = Math.max(today - 28, Math.max(...earliest) + 1);
      past < today;
      past++
    ) {
      if (days.get(past)?.status === "closed") closures++;
      else if (!days.has(past) && !activity.has(past)) silent++;
    }
    for (const [previous, outcome] of history) {
      const age = today - previous;
      if (age > 28) break;
      if (outcome.status === "closed") continue;
      recent++;
      const weekday = previous % 7;
      counts.set(weekday, (counts.get(weekday) ?? 0) + 1);
      gap = Math.min(gap, age);
    }
    observedRate = (recent + 2) / (recent + silent + closures + 4);
  }
  return Array.from({ length: 7 }, (_, i) => {
    const day = today + i;
    let d = days.get(day) ?? empty();
    const observed = d.status;
    const elapsed = !i && d.end !== null && minute >= d.end;
    const evening = t.eveningHour * 60;
    const afterMorning =
      (d.status === "ended" || elapsed) &&
      d.start !== null &&
      d.start < evening &&
      history.some(([, v]) => v.start >= evening);
    if (afterMorning) d = { ...empty(), links: d.links };

    const {
      preparing: prep,
      aiPrep,
      prepByRules,
      prepSeen,
      photoPrep,
      schedule: _schedule,
      ai,
      earlier,
      ...result
    } = d;
    const active = prep != null && !i && minute - prep <= t.prepWindowMinutes;
    result.date = iso(day);
    result.estimatedStart = result.estimatedSignup = false;
    if (elapsed && !afterMorning) result.status = "ended";
    if (observed !== "unknown") onOpenFeatures?.(result.date, null, observed);
    if (result.status === "closed" || result.status === "ended") {
      result.score = result.status === "closed" ? 0 : 100;
      result.reason =
        result.status === "closed"
          ? "店舗の休業告知"
          : (d.status === "ended" ? "終了告知" : "告知の終了時刻を経過") +
            (d.start !== null && d.start < t.eveningHour * 60
              ? "。夜の部は未告知"
              : "");
      return result;
    }
    const relevant = afterMorning
      ? history.filter(([, v]) => v.start >= evening || v.status === "closed")
      : history;
    const weekday = relevant.filter(([key]) => (day - key) % 7 === 0);
    const same = weekday.length >= t.weekdaySamples;
    const pool = (same ? weekday : relevant).map(([, v]) => v);
    const open = pool.filter((v) => v.status !== "closed");
    const known = d.status === "open";
    result.score = known
      ? 100
      : pool.length
        ? Math.round(
            (100 * (open.length + t.priorPerOutcome)) /
              (pool.length + 2 * t.priorPerOutcome),
          )
        : null;
    if (active && !known) {
      const base = result.score ?? 50;
      const weight = aiPrep ? t.aiPrepWeight : t.prepWeight;
      result.score = Math.min(99, Math.round(base + (100 - base) * weight));
    }
    const modeledOpen = !i && openModel && observed === "unknown";
    if (observed === "unknown" && (modeledOpen || onOpenFeatures)) {
      const context = {
        day,
        horizon: i,
        minute,
        prepAge: active ? Math.max(0, minute - prep) : null,
        gap,
        recentRate: recent / 28,
        weekdayRate: (counts.get(day % 7) ?? 0) / 4,
        observedRate,
        activity: !i && activity.has(today),
      };
      onOpenFeatures?.(result.date, context, observed);
      if (modeledOpen)
        result.openProbability = result.score = Math.max(
          1,
          Math.min(99, Math.round(100 * predictOpen(context, openModel))),
        );
    }
    if (photoPrep && !i && !known && !active) {
      result.score = Math.min(99, (result.score ?? 50) + t.photoPrepBoost);
      if (modeledOpen) result.openProbability = result.score;
    }
    result.outlook =
      result.score == null
        ? "告知待ち"
        : result.score >= t.likelyScore
          ? "営業しそう"
          : result.score < t.unlikelyBelow
            ? "休業寄り"
            : "まだ不明";
    const reasons = afterMorning
      ? ["朝・昼営業は終了。夜は未告知"]
      : known
        ? ["公式告知あり"]
        : ["営業未告知"];
    if (active && !known && !modeledOpen)
      reasons.push(
        aiPrep ? "AIが準備と推定し上方補正" : "準備の投稿で上方補正",
      );
    if (active && known && aiPrep) reasons.push("準備時点はAI推定");
    if (photoPrep && !i && !known && !active)
      reasons.push("店舗の写真からAIが仕込みの可能性を推定");
    if (earlier)
      reasons.push(
        earlier.start !== null && earlier.start < evening
          ? "朝・昼営業と区別"
          : "前の営業回と区別",
      );
    if (modeledOpen)
      reasons.push("直近の営業実績・経過時刻・当日の投稿から算出");
    else if (pool.length)
      reasons.push(
        `直近${t.historyDays}日間・${same ? "同曜日" : "全曜日"}の観測${pool.length}日中${open.length}日営業`,
      );
    else if (!known) reasons.push("履歴不足");
    const starts = open.filter((v) => v.start !== null);
    const night = starts.filter((v) => v.start >= t.eveningHour * 60);
    const preferNight =
      d.start !== null
        ? d.start >= evening
        : active
          ? prep >= evening
          : d.signup >= evening || night.length >= starts.length / 2;
    const sample = preferNight
      ? night
      : starts.filter((v) => v.start < evening);
    const leads = sample
      .filter((v) => v.signup !== null && v.start >= v.signup)
      .map((v) => v.start - v.signup);
    result.samples = {
      observed: pool.length,
      starts: sample.length,
      leads: leads.length,
    };
    const lead = leads.length ? rounded(median(leads)) : t.signupLead;
    const wantsSignup = d.signup === null && d.signupStatus === "unknown";
    let startReason = -1;
    const estimateStart = (when, why) => {
      result.start = when;
      startReason = reasons.length;
      reasons.push(why);
    };
    if (
      wantsSignup &&
      ai?.signup != null &&
      (d.start === null || ai.signup <= d.start)
    ) {
      result.signup = ai.signup;
      reasons.push("AIが記帳時刻を推定");
    }
    if (
      d.start === null &&
      ai?.start != null &&
      ai.start >= (result.signup ?? 0)
    ) {
      estimateStart(ai.start, "AIが開店時刻を推定");
    }
    const hasDirectStart = result.start !== null;
    const timingContext = {
      day,
      minute: i ? null : minute,
      open: result.start,
      signup: result.signup,
      prep: active ? prep : null,
      prepByRules,
      prepSeen: Boolean(prepSeen),
      wantsSignup: wantsSignup && result.signup === null,
      wantsMenu: !known && !d.menu && !ai?.menu,
      menuCache,
    };
    onTimingFeatures?.(result.date, timingContext, relevant, afterMorning);
    if (
      showBeforePrepDistribution &&
      eligibleBeforePrep({
        ...timingContext,
        status: d.status,
        hasCalls: d.calls.length > 0,
        afterMorning,
      })
    ) {
      const start = timingDistribution(
        relevant,
        timingContext,
        "start",
        beforePrepDistribution,
      );
      const signup = wantsSignup
        ? timingDistribution(
            relevant,
            timingContext,
            "signup",
            beforePrepDistribution,
          )
        : null;
      if (start || signup) result.timingDistributions = { start, signup };
    }
    const estimate = predictTiming(relevant, timingContext, timingModel);
    if (estimate.start && result.start === null) {
      estimateStart(
        estimate.start.minute,
        `過去${estimate.start.n}回の条件付き分布から開店を推定`,
      );
      result.samples.starts = estimate.start.n;
    }
    if (
      estimate.signup &&
      wantsSignup &&
      result.signup === null &&
      (result.start === null || estimate.signup.minute <= result.start)
    ) {
      result.signup = estimate.signup.minute;
      result.samples.signups = estimate.signup.n;
      reasons.push(`過去${estimate.signup.n}回の条件付き分布から記帳を推定`);
    }
    if (active && wantsSignup && result.signup === null) {
      const { delay, n } = prepDelay(
        history,
        prep,
        "signup",
        t.prepSignupMinutes,
      );
      if (result.start === null || prep + delay <= result.start) {
        result.signup = prep + delay;
        reasons.push(`準備から記帳まで${delay}分（${n ? n + "回" : "仮値"}）`);
      }
    }
    if (active && result.start === null) {
      const { delay, n } = prepDelay(
        history,
        prep,
        "start",
        t.prepStartMinutes,
      );
      if (prep + delay >= (result.signup ?? 0)) {
        estimateStart(
          prep + delay,
          `準備から開店まで${delay}分（${n ? n + "回" : "仮値"}）`,
        );
      }
    }
    if (result.start === null && result.signup !== null) {
      estimateStart(rounded(result.signup + lead), "記帳から開店を推定");
    }
    if (result.start === null && sample.length) {
      estimateStart(
        rounded(median(sample.map((v) => v.start))),
        `開店は${preferNight ? "夜" : "朝昼"}の時刻が分かる${sample.length}回の中央値`,
      );
    }
    if (wantsSignup && result.signup === null && result.start !== null) {
      result.signup = Math.max(0, result.start - lead);
      reasons.push(
        `記帳は開店${lead}分前と推定（${leads.length ? leads.length + "回の中央値" : "仮値"}）`,
      );
    }
    if (!i && useCallOpening && !hasDirectStart && d.calls[0]?.block === "A") {
      const first = d.calls[0].minute;
      const onePass = d.calls.every(
        (call, index) =>
          !index ||
          (call.block >= d.calls[index - 1].block && call.block !== "A"),
      );
      if (onePass && (result.signup == null || result.signup <= first)) {
        result.start = first;
        result.startSource = "firstCall";
        result.samples.starts = 0;
        reasons[startReason < 0 ? reasons.length : startReason] =
          "A枠の呼出時刻から開店を推定";
      }
    }
    result.estimatedStart = d.start === null && result.start !== null;
    result.estimatedSignup = d.signup === null && result.signup !== null;
    if (
      showPrepOpeningRange &&
      result.estimatedStart &&
      !hasDirectStart &&
      active &&
      prepByRules &&
      prep >= prepOpeningRange.earliestPrep &&
      !afterMorning &&
      !d.calls.length &&
      result.start + prepOpeningRange.upperOffset >= minute
    ) {
      result.startRange = {
        from: result.start + prepOpeningRange.lowerOffset,
        to: result.start + prepOpeningRange.upperOffset,
      };
    }
    if (
      d.start === null &&
      result.start !== null &&
      result.startSource !== "firstCall" &&
      !i &&
      result.start < minute
    )
      reasons.push("推定時刻を経過");
    if (!d.menu && ai?.menu) {
      result.menu = "候補：" + ai.menu;
      reasons.push("AIがメニューを推定");
    } else if (estimate.menu) {
      const { label, count, n } = estimate.menu;
      result.menu = `候補：${label}（過去${count}回）`;
      result.samples.menuMatches = count;
      result.samples.menuTotal = n;
      reasons.push(`品名を分類できた${n}回からメニュー系統を推定`);
    } else if (!d.menu) {
      const { name, count, total, tied } = popularMenu(
        starts.length ? sample : open,
      );
      result.samples.menuMatches = count;
      result.samples.menuTotal = total;
      if (name) {
        result.menu = `候補：${name}（過去${count}回）`;
        reasons.push(
          `品名が分かる${total}回から選択${tied > 1 ? "（同率のため直近を表示）" : ""}`,
        );
      }
    }
    result.reason = reasons.join("。");
    return result;
  });
}
