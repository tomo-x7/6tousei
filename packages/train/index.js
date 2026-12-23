import { callPace, projectCallTimes } from "./call-model.js";
import { nextCallPoint, nextCallTuning } from "./next-call.js";

// 初期値の出典と見直し方法は docs/train.md を参照。
export const trainTuning = Object.freeze({
  rolloverHour: 6,
  minutesPerBlock: 21,
  callToBowl: 50,
  meal: 15,
  initialBlocks: 13,
});

const unavailable = (note) => ({ last: null, note, rows: [] });
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function trainMinute(time) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const [hours, minutes] = time.split(":").map(Number);
  return (hours < trainTuning.rolloverHour ? hours + 24 : hours) * 60 + minutes;
}

// 同じ営業回で実際に呼び出しと着丼を対応付けられる報告だけを使う。
function estimateWait(calls, reports, date, current) {
  const byBlock = new Map(calls.map((c) => [c.block, c.minute]));
  const samples = reports
    .filter(
      (r) =>
        r.date === date &&
        byBlock.has(r.block) &&
        Number.isInteger(r.minute) &&
        r.minute <= current,
    )
    .map((r) => r.minute - byBlock.get(r.block))
    .filter((delay) => delay >= 0)
    .sort((a, b) => a - b);
  const upperMedian = samples[Math.floor(samples.length / 2)] ?? 0;
  return Math.max(trainTuning.callToBowl, upperMedian);
}

export function train(
  day,
  settings,
  reports = [],
  now = new Date(),
  { useNextCall = nextCallTuning.enabled } = {},
) {
  if (day.status === "closed") return unavailable("休業のため試算できません。");
  if (day.status === "ended")
    return unavailable("この回の営業は終了しました。");
  if (day.signupStatus === "free")
    return unavailable("記帳解除中です。直接並ぶ場合の待ち時間は不明です。");

  const midnight = Date.parse(day.date + "T00:00:00+09:00");
  const current = Math.floor((now.getTime() - midnight) / 60000);
  const estimates = predictBlocks(day, reports, current, useNextCall);
  if (!estimates.rows.length) return estimates;
  const deadline = trainMinute(settings.train);
  const walk = Number(settings.walk);
  const buffer = Number(settings.buffer);
  if (
    deadline === null ||
    ![walk, buffer].every((n) => Number.isInteger(n) && n >= 0)
  ) {
    return unavailable("終電時刻と徒歩・余裕の分数を確認してください。");
  }
  if (current >= deadline)
    return unavailable("この営業日の終電時刻を過ぎています。");

  let last = null;
  let latestArrival = -Infinity;
  const rows = estimates.rows.map(({ block, call, bowl, lateCall }) => {
    const arrival = bowl + trainTuning.meal + walk;
    const lateArrival = lateCall == null ? null : arrival + lateCall - call;
    latestArrival = Math.max(latestArrival, lateArrival ?? arrival);
    const safe = latestArrival + buffer <= deadline;
    if (safe) last = block;
    return { block, call, bowl, arrival, lateArrival, safe };
  });
  return { last, rows, note: estimates.note };
}

// Shared with the Worker. No user-specific train times or walking speeds.
export function blockForecast(
  day,
  reports,
  now,
  { useNextCall = nextCallTuning.enabled } = {},
) {
  if (
    day.status === "closed" ||
    day.status === "ended" ||
    day.signupStatus === "free"
  )
    return [];
  const current = Math.floor(
    (+now - Date.parse(day.date + "T00:00:00+09:00")) / 60000,
  );
  return predictBlocks(day, reports, current, useNextCall).rows;
}
function predictBlocks(day, reports, current, useNextCall) {
  const ordered = (day.calls ?? []).slice().sort((a, b) => a.minute - b.minute);
  const calls = ordered.filter(
    (call, i) => i === 0 || call.block !== ordered[i - 1].block,
  );
  const latest = calls.at(-1);
  if (!latest && !Number.isInteger(day.start)) {
    return unavailable("開店時刻または呼び出しが分かると試算できます。");
  }
  if (calls.some((c, i) => i > 0 && c.block < calls[i - 1].block)) {
    return unavailable(
      "ブロックが一巡した可能性があります。最新の呼び出しをご確認ください。",
    );
  }

  const t = trainTuning;
  const next = latest ? alphabet.indexOf(latest.block) + 1 : 0;
  const pace = latest ? callPace(calls[0], latest) : t.minutesPerBlock;
  const wait = estimateWait(calls, reports, day.date, current);
  const limit = Number.isInteger(day.end)
    ? alphabet.length
    : Math.max(t.initialBlocks, next + 1);
  const end = Math.min(limit, alphabet.length);
  const projections = latest
    ? projectCallTimes(latest, current, pace, end - next)
    : [];
  const rows = [];
  for (let i = next; i < end; i++) {
    const offset = i - next;
    const { call: baseline, lateCall } = projections[offset] ?? {
      call: Math.max(current, day.start) + offset * pace,
      lateCall: null,
    };
    if (Number.isInteger(day.end) && baseline >= day.end) break;
    const call =
      useNextCall && latest && offset === 0
        ? nextCallPoint(calls, current, projections, day.end)
        : baseline;
    rows.push({ block: alphabet[i], call, bowl: call + wait, lateCall });
  }
  if (!rows.length)
    return unavailable(
      "予測できる次の枠がありません。最新の案内をご確認ください。",
    );

  const signup =
    day.signupStatus === "closed" ? "記帳終了・記帳済みの方向け。" : "";
  const anchor = latest ? latest.block + "呼出後" : "開店から";
  const quantileNote = rows.some((row) => row.lateCall != null)
    ? "遅い側の駅着を表示できる枠は、過去データから求めた呼出の遅れを終電判定に含めます。"
    : "呼出のばらつきは判定に含みません。";
  return {
    last: null,
    rows,
    note:
      signup +
      anchor +
      "約" +
      pace +
      "分刻み、着丼まで" +
      wait +
      "分＋食事" +
      t.meal +
      "分で試算。" +
      quantileNote +
      "枠の有無や乗車は保証されません。",
  };
}
