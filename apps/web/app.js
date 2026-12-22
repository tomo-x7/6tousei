import { train } from "@rokutosei/train";
const $ = (id) => document.getElementById(id);
const escape = (s) =>
  String(s).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const time = (m) =>
  m == null
    ? "—"
    : String(Math.floor(m / 60)).padStart(2, "0") +
      ":" +
      String(m % 60).padStart(2, "0");
const dateLabel = (s) =>
  Number(s.slice(5, 7)) +
  "/" +
  Number(s.slice(-2)) +
  "（" +
  "日月火水木金土"[new Date(s).getUTCDay()] +
  "）";
const stamp = (s) =>
  s
    ? new Date(s).toLocaleString("ja-JP", {
        timeZone: "Asia/Tokyo",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "なし";
const label = (d) =>
  ({
    closed: "休業",
    ended: "営業終了",
    open: "営業告知あり",
    unknown: d.score == null ? "告知待ち" : d.outlook,
  })[d.status];
const signup = (d) =>
  d.signupStatus === "started" &&
  d.signup != null &&
  Date.now() < Date.parse(d.date + "T00:00:00+09:00") + d.signup * 60000
    ? "記帳予定"
    : {
        free: "記帳解除",
        closed: "受付終了",
        started: "記帳開始",
        unknown: "記帳",
      }[d.signupStatus];
const value = (d, k) =>
  time(d[k]) +
  (d[k] != null && d["estimated" + k[0].toUpperCase() + k.slice(1)]
    ? "<small>頃</small>"
    : "");
const link = (url, title) =>
  '<a target="_blank" rel="noopener noreferrer" href="' +
  escape(url) +
  '">' +
  escape(title) +
  " ↗</a>";
const evidence = (d) =>
  "<p>" +
  escape(d.reason) +
  "</p>" +
  d.links.map((url, i) => link(url, "投稿" + (i + 1))).join("　");
let data;
function render() {
  const { days, reports, sources } = data,
    d = days[0];
  const latest = d.calls.at(-1);
  $("today").innerHTML =
    '<div class="kicker">本日　' +
    dateLabel(d.date) +
    "　" +
    (d.status === "unknown" ? "予測" : "店舗情報") +
    "</div><h3>" +
    label(d) +
    "</h3>" +
    (Number.isFinite(d.openProbability)
      ? '<p class="muted">本日の推定営業確率 ' + d.openProbability + "%</p>"
      : "") +
    '<div class="hours"><div>' +
    signup(d) +
    "<b>" +
    (["free", "closed"].includes(d.signupStatus) ? "—" : value(d, "signup")) +
    "</b></div><div>開店" +
    (d.end != null ? " 〜 終了" : "") +
    "<b>" +
    value(d, "start") +
    (d.end != null ? " – " + time(d.end) : "") +
    "</b></div></div>" +
    '<div class="menu">' +
    escape(d.menu || "メニュー未発表") +
    "</div>" +
    (latest
      ? "<strong>最新の呼び出し　" +
        latest.block +
        "枠　" +
        time(latest.minute) +
        "</strong>"
      : "") +
    evidence(d);
  $("week").innerHTML = days
    .map(
      (d, i) =>
        '<details><summary class="line"><b>' +
        dateLabel(d.date) +
        "</b><span>" +
        (Number.isFinite(d.openProbability)
          ? d.openProbability + "%"
          : d.status === "unknown" && d.score != null
            ? d.score + "点"
            : label(d)) +
        "</span><span>" +
        value(d, "signup") +
        "</span><span>" +
        value(d, "start") +
        '</span></summary><div class="detail">' +
        escape(d.menu || "メニュー未発表") +
        evidence(d) +
        '<button data-day="' +
        i +
        '">この日の終電を確認</button></div></details>',
    )
    .join("");
  const selected = $("date").value;
  $("date").innerHTML = days
    .map(
      (d) =>
        '<option value="' +
        d.date +
        '">' +
        dateLabel(d.date) +
        "　" +
        value(d, "start").replace(/<\/?small>/g, "") +
        "</option>",
    )
    .join("");
  if (days.some((d) => d.date === selected)) $("date").value = selected;
  renderSources(sources);
  renderReports(reports);
  $("board").hidden = false;
  calculate();
}
function renderSources(sources) {
  $("sources").innerHTML = sources
    .map((s) => {
      const p = s.latest;
      return (
        "<article>" +
        link("https://x.com/" + s.account, "@" + s.account) +
        "<p>" +
        escape(p?.text?.slice(0, 190) || "本文なし") +
        "</p>" +
        (p
          ? link(
              "https://x.com/" + s.account + "/status/" + p.id,
              stamp(p.createdAt),
            )
          : "") +
        '<p class="muted">自動取得の最終成功　' +
        stamp(s.success) +
        (s.provider === "rss"
          ? "　予備RSS（更新目安40分以上）"
          : s.provider === "teapawt"
            ? "　予備経路（teapawt）"
            : s.provider === "fx"
              ? "　FxTwitter v2"
              : "") +
        (s.retryAt > Date.now() ? "　再試行 " + stamp(s.retryAt) : "") +
        "</p></article>"
      );
    })
    .join("");
}
function renderReports(reports) {
  $("reports").innerHTML = reports.length
    ? reports
        .slice(0, 6)
        .map(
          (r) =>
            "<span>" +
            dateLabel(r.date) +
            r.block +
            "枠　" +
            time(r.minute) +
            "</span>",
        )
        .join("")
    : "まだ記録はありません";
}
function calculate() {
  const d = data.days.find((d) => d.date === $("date").value);
  const settings = {
    train: $("train").value,
    walk: $("walk").value,
    buffer: $("buffer").value,
  };
  if (!["train", "walk", "buffer"].every((k) => $(k).validity.valid)) {
    $("result").textContent = "有効な時刻と0〜180分の値を入力してください";
    return;
  }
  try {
    localStorage.setItem("lastTrain", JSON.stringify(settings));
  } catch {}
  const { last, note, rows } = train(d, settings, data.reports);
  $("result").innerHTML =
    '<div class="answer">' +
    (last
      ? "目安は <b>" + last + " 枠</b> まで"
      : rows.length
        ? "余裕を持てる枠なし"
        : "試算できません") +
    "</div><p>" +
    escape(note) +
    "</p>" +
    (rows.length
      ? "<details><summary>枠ごとの時刻を見る</summary><table><thead><tr><th>枠</th><th>呼出</th><th>着丼</th><th>駅着</th><th>遅い側の駅着</th><th>終電目安</th></tr></thead><tbody>" +
        rows
          .map(
            (r) =>
              "<tr><td>" +
              r.block +
              "</td><td>" +
              time(r.call) +
              "</td><td>" +
              time(r.bowl) +
              "</td><td>" +
              time(r.arrival) +
              "</td><td>" +
              time(r.lateArrival) +
              "</td><td>" +
              (r.safe ? "○" : "×") +
              "</td></tr>",
          )
          .join("") +
        "</tbody></table></details>"
      : "");
}
async function api(path, payload) {
  const r = await fetch(
    "/api/" + path,
    payload
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      : {},
  );
  const body = await r.json().catch(() => null);
  if (!r.ok || !body)
    throw Error(
      body?.error || "取得できません。ログイン状態をご確認ください。",
    );
  return body;
}
let sequence = 0;
async function load(background = false) {
  if (background === true && $("refresh").disabled) return;
  const current = ++sequence;
  $("refresh").disabled = true;
  try {
    const next = await api(
      "dashboard" +
        (background === true && data?.version
          ? "?since=" + encodeURIComponent(data.version)
          : ""),
    );
    if (current !== sequence) return;
    if (next.health) {
      data.sources = data.sources.map((s) => ({
        ...s,
        ...next.health.find((h) => s.account === h.account),
      }));
      renderSources(data.sources);
      const expanded = $("result").querySelector("details[open]");
      calculate();
      if (expanded)
        $("result").querySelector("details")?.setAttribute("open", "");
    } else {
      const openDates = Array.from(
        $("week").querySelectorAll("details"),
        (el, i) => (el.open ? data?.days[i].date : null),
      );
      const expanded = $("result").querySelector("details[open]");
      data = next;
      render();
      $("week")
        .querySelectorAll("details")
        .forEach((el, i) => {
          el.open = openDates.includes(data.days[i].date);
        });
      if (expanded)
        $("result").querySelector("details")?.setAttribute("open", "");
    }
    const warnings = data.sources.filter(
      (s) =>
        s.error ||
        s.failures ||
        !s.success ||
        Date.now() - Date.parse(s.success) >
          (s.provider === "fx" ? 180000 : 900000),
    );
    $("notice").textContent = warnings.length
      ? "情報の反映が遅れている可能性があります。公式投稿もご確認ください。 " +
        warnings
          .map(
            (s) =>
              "@" +
              s.account +
              " " +
              (s.error || (s.failures ? "予備経路を利用中" : "")),
          )
          .join(" ")
      : "";
  } catch (e) {
    if (current !== sequence) return;
    $("notice").textContent =
      e.message + "　表示中の情報は古い可能性があります。";
  } finally {
    if (current === sequence) $("refresh").disabled = false;
  }
}
$("refresh").onclick = load;
$("trip").oninput = calculate;
$("week").onclick = (e) => {
  if (e.target.dataset.day != null) {
    $("date").selectedIndex = Number(e.target.dataset.day);
    calculate();
    $("trip").scrollIntoView();
  }
};
try {
  for (const k of ["train", "walk", "buffer"])
    $(k).value =
      JSON.parse(localStorage.getItem("lastTrain"))?.[k] ?? $(k).value;
} catch {}
$("block").innerHTML = Array.from(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  (c) => "<option>" + c + "</option>",
).join("");
const now = new Date(Date.now() + 9 * 3600000).toISOString();
$("report").elements.date.value = now.slice(0, 10);
$("report").elements.time.value = now.slice(11, 16);
for (const id of ["report", "status"]) {
  const form = $(id);
  const msg = document.createElement("p");
  msg.setAttribute("role", "status");
  form.after(msg);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const p = Object.fromEntries(new FormData(form));
    if (id === "report") {
      const [h, m] = p.time.split(":").map(Number);
      p.minute = (h < 6 ? h + 24 : h) * 60 + m;
      if (h < 6)
        p.date = new Date(Date.parse(p.date) - 86400000)
          .toISOString()
          .slice(0, 10);
    }
    const btn = form.querySelector("button");
    btn.disabled = true;
    msg.textContent = "送信中…";
    try {
      await api(id, p);
      msg.textContent = "保存しました";
      await load();
    } catch (err) {
      msg.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
}
load();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) load(true);
});
setInterval(() => {
  if (!document.hidden) load(true);
}, 30000);
