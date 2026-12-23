import { useEffect, useRef, useState } from "react";
import { train } from "@rokutosei/train";

function time(minutes) {
  if (minutes == null) return "—";
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  return hours + ":" + String(minutes % 60).padStart(2, "0");
}

function dateLabel(date) {
  const day = "日月火水木金土"[new Date(date).getUTCDay()];
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8))}（${day}）`;
}

function stamp(value) {
  return value
    ? new Date(value).toLocaleString("ja-JP", {
        timeZone: "Asia/Tokyo",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "なし";
}

function dayLabel(day) {
  return {
    closed: "休業",
    ended: "営業終了",
    open: "営業告知あり",
    unknown: day.score == null ? "告知待ち" : day.outlook,
  }[day.status];
}

function signupLabel(day, now) {
  if (
    day.signupStatus === "started" &&
    day.signup != null &&
    now < Date.parse(day.date + "T00:00:00+09:00") + day.signup * 60_000
  )
    return "記帳予定";

  return {
    free: "記帳解除",
    closed: "受付終了",
    started: "記帳開始",
    unknown: "記帳",
  }[day.signupStatus];
}

function TimeValue({ minutes, estimated }) {
  return (
    <>
      {time(minutes)}
      {minutes != null && estimated && <small>頃</small>}
    </>
  );
}

function ExternalLink({ href, children }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children} ↗
    </a>
  );
}

function Evidence({ day }) {
  return (
    <>
      <p>{day.reason}</p>
      <div className="evidence-links">
        {day.links.map((url, index) => (
          <ExternalLink key={url} href={url}>
            投稿{index + 1}
          </ExternalLink>
        ))}
      </div>
    </>
  );
}

function TimingDistributions({ values }) {
  if (!values) return null;
  const charts = [
    ["開店", values.start],
    ["記帳", values.signup],
  ].filter(([, value]) => value);
  const peak = Math.max(0.01, ...charts.flatMap(([, value]) => value.bins));
  return (
    <details className="timing-distributions">
      <summary>準備投稿前の時間帯別の見込み</summary>
      <p className="muted">営業・記帳があった過去の日をもとにした目安です。</p>
      {charts.map(
        ([
          label,
          { from, to, bins, samples, firstMinute, binMinutes, likelyHours },
        ]) => (
          <figure key={label} className="timing-distribution">
            <figcaption>
              <strong>{label}</strong>の目安 {time(from)}〜{time(to)}
              <small>（過去{samples}日）</small>
            </figcaption>
            <div
              className="timing-bars"
              role="list"
              aria-label={label + "の時間帯別の見込み"}
            >
              {bins.map((share, index) => {
                const at = firstMinute + index * binMinutes;
                const included = likelyHours.some(
                  (range) => at >= range.from && at < range.to,
                );
                const text =
                  time(at) +
                  "〜" +
                  time(at + binMinutes) +
                  " " +
                  Math.round(share * 100) +
                  "%";
                return (
                  <span
                    key={at}
                    role="listitem"
                    title={text}
                    aria-label={text}
                    className={included ? "likely" : undefined}
                  >
                    <i
                      style={{
                        height: Math.max(1, (100 * share) / peak) + "%",
                      }}
                    />
                  </span>
                );
              })}
            </div>
            <div className="timing-axis" aria-hidden="true">
              {["06時", "12時", "18時", "24時", "30時"].map((label) => (
                <span key={label}>{label}</span>
              ))}
            </div>
            <small>
              集中する時間帯{" "}
              {likelyHours
                .map((range) => time(range.from) + "〜" + time(range.to))
                .join(" ／ ")}
            </small>
          </figure>
        ),
      )}
    </details>
  );
}

function Today({ day, now }) {
  const latest = day.calls.at(-1);
  return (
    <section className="hero" aria-label="本日の営業情報">
      <img src="/bowl.svg" alt="" />
      <div id="today">
        <div className="kicker">
          本日　{dateLabel(day.date)}　
          {day.status === "unknown" ? "予測" : "店舗情報"}
        </div>
        <h3>{dayLabel(day)}</h3>
        {Number.isFinite(day.openProbability) && (
          <p className="muted">本日の推定営業確率 {day.openProbability}%</p>
        )}
        <div className="hours">
          <div>
            {signupLabel(day, now)}
            <b>
              {["free", "closed"].includes(day.signupStatus) ? (
                "—"
              ) : (
                <TimeValue
                  minutes={day.signup}
                  estimated={day.estimatedSignup}
                />
              )}
            </b>
          </div>
          <div>
            {day.end == null ? "開店" : "開店 〜 終了"}
            <b>
              <TimeValue minutes={day.start} estimated={day.estimatedStart} />
              {day.end != null && " – " + time(day.end)}
            </b>
            {day.startRange && (
              <small>
                準備投稿後の目安 {time(day.startRange.from)}〜
                {time(day.startRange.to)}
              </small>
            )}
          </div>
        </div>
        <TimingDistributions values={day.timingDistributions} />
        <div className="menu">{day.menu || "メニュー未発表"}</div>
        {latest && (
          <strong>
            最新の呼び出し　{latest.block}枠　{time(latest.minute)}
          </strong>
        )}
        <Evidence day={day} />
      </div>
    </section>
  );
}

function Week({ days, onSelectDate }) {
  return (
    <section>
      <h2>一週間の見通し</h2>
      <div className="head line">
        <span>営業日</span>
        <span>見込み</span>
        <span>記帳</span>
        <span>開店</span>
      </div>
      {days.map((day) => (
        <details key={day.date}>
          <summary className="line">
            <b>{dateLabel(day.date)}</b>
            <span>
              {Number.isFinite(day.openProbability)
                ? day.openProbability + "%"
                : day.status === "unknown" && day.score != null
                  ? day.score + "点"
                  : dayLabel(day)}
            </span>
            <span>
              <TimeValue minutes={day.signup} estimated={day.estimatedSignup} />
            </span>
            <span>
              <TimeValue minutes={day.start} estimated={day.estimatedStart} />
            </span>
          </summary>
          <div className="detail">
            {day.menu || "メニュー未発表"}
            <Evidence day={day} />
            <button type="button" onClick={() => onSelectDate(day.date)}>
              この日の終電を確認
            </button>
          </div>
        </details>
      ))}
      <p className="muted">
        当日の％は未告知時の推定営業確率です。翌日以降の点数は過去の営業傾向を示す参考値です。時刻の「頃」は推定です。
      </p>
    </section>
  );
}

const defaultSettings = { train: "00:15", walk: "10", buffer: "15" };

function readTrainSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem("lastTrain"));
    return {
      train: String(saved?.train ?? defaultSettings.train),
      walk: String(saved?.walk ?? defaultSettings.walk),
      buffer: String(saved?.buffer ?? defaultSettings.buffer),
    };
  } catch {
    return defaultSettings;
  }
}

function Trip({ days, day, onSelectDate, reports, now, sectionRef }) {
  const [settings, setSettings] = useState(readTrainSettings);
  const valid =
    /^([01]\d|2[0-3]):[0-5]\d$/.test(settings.train) &&
    [settings.walk, settings.buffer].every((value) => {
      const number = Number(value);
      return (
        value !== "" && Number.isInteger(number) && number >= 0 && number <= 180
      );
    });

  useEffect(() => {
    if (!valid) return;
    try {
      localStorage.setItem("lastTrain", JSON.stringify(settings));
    } catch {}
  }, [valid, settings]);

  function update(event) {
    const { name, value } = event.currentTarget;
    setSettings((previous) => ({ ...previous, [name]: value }));
  }

  const result = valid ? train(day, settings, reports, new Date(now)) : null;
  return (
    <section id="trip" ref={sectionRef}>
      <h2>終電チェック</h2>
      <label className="choice">
        営業日
        <select
          value={day.date}
          onChange={(event) => onSelectDate(event.target.value)}
        >
          {days.map((date) => (
            <option key={date.date} value={date.date}>
              {dateLabel(date.date)}　{time(date.start)}
              {date.start != null && date.estimatedStart ? "頃" : ""}
            </option>
          ))}
        </select>
      </label>
      <div className="fields">
        <label>
          終電
          <input
            name="train"
            type="time"
            required
            value={settings.train}
            onChange={update}
          />
        </label>
        <label>
          駅まで（分）
          <input
            name="walk"
            type="number"
            min="0"
            max="180"
            required
            value={settings.walk}
            onChange={update}
          />
        </label>
        <label>
          余裕（分）
          <input
            name="buffer"
            type="number"
            min="0"
            max="180"
            required
            value={settings.buffer}
            onChange={update}
          />
        </label>
      </div>
      <div aria-live="polite">
        {result ? (
          <TrainResult {...result} />
        ) : (
          "有効な時刻と0〜180分の値を入力してください"
        )}
      </div>
      <p className="muted">
        初期設定は一例です。変更はこの端末に保存されます。0〜5時台の終電は翌日扱いです。
      </p>
    </section>
  );
}

function TrainResult({ last, note, rows }) {
  return (
    <>
      <div className="answer">
        {last ? (
          <>
            目安は <b>{last} 枠</b> まで
          </>
        ) : rows.length ? (
          "余裕を持てる枠なし"
        ) : (
          "試算できません"
        )}
      </div>
      <p>{note}</p>
      {rows.length > 0 && (
        <details>
          <summary>枠ごとの時刻を見る</summary>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>枠</th>
                  <th>呼出</th>
                  <th>着丼</th>
                  <th>駅着</th>
                  <th>遅い側の駅着</th>
                  <th>終電目安</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.block}>
                    <td>{row.block}</td>
                    <td>{time(row.call)}</td>
                    <td>{time(row.bowl)}</td>
                    <td>{time(row.arrival)}</td>
                    <td>{time(row.lateArrival)}</td>
                    <td>{row.safe ? "○" : "×"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </>
  );
}

function SubmissionForm({ id, onSubmit, button, children }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(event) {
    event.preventDefault();
    const payload = Object.fromEntries(new FormData(event.currentTarget));
    setPending(true);
    setMessage("送信中…");
    try {
      await onSubmit(payload);
      setMessage("保存しました");
    } catch (err) {
      setMessage(err.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <form id={id} onSubmit={submit}>
        {children}
        <button disabled={pending}>{button}</button>
      </form>
      <p role="status">{message}</p>
    </>
  );
}

function Reports({ reports, now, onReport }) {
  const [initialTime] = useState(() =>
    new Date(now + 9 * 3600_000).toISOString(),
  );
  function report({ date, time, block }) {
    const [hours, minutes] = time.split(":").map(Number);
    if (hours < 6)
      date = new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10);
    return onReport({
      date,
      block,
      minute: (hours < 6 ? hours + 24 : hours) * 60 + minutes,
    });
  }

  return (
    <section className="bottom">
      <h2>みんなの着丼記録</h2>
      <div id="reports">
        {reports.length
          ? reports.slice(0, 6).map(({ date, block, minute }, index) => (
              <span key={index}>
                {dateLabel(date)}
                {block}枠　{time(minute)}
              </span>
            ))
          : "まだ記録はありません"}
      </div>
      <SubmissionForm id="report" button="記録する" onSubmit={report}>
        <label>
          着丼した日
          <input
            type="date"
            name="date"
            required
            defaultValue={initialTime.slice(0, 10)}
          />
        </label>
        <label>
          ブロック
          <select name="block">
            {Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (block) => (
              <option key={block}>{block}</option>
            ))}
          </select>
        </label>
        <label>
          着丼時刻
          <input
            name="time"
            type="time"
            required
            defaultValue={initialTime.slice(11, 16)}
          />
        </label>
      </SubmissionForm>
      <p className="muted">
        過去48時間分を受付。日付は暦どおりに入力してください。同じ営業日の再投稿で自分の記録を上書きします。
      </p>
    </section>
  );
}

function Sources({ sources, now, onStatus }) {
  return (
    <section className="bottom">
      <h2>公式アカウントの投稿</h2>
      <div className="feeds">
        {sources.map(({ account, latest, success, provider, retryAt }) => {
          const url = "https://x.com/" + account;
          return (
            <article key={account}>
              <ExternalLink href={url}>@{account}</ExternalLink>
              <p>{latest?.text?.slice(0, 190) || "本文なし"}</p>
              {latest && (
                <ExternalLink href={url + "/status/" + latest.id}>
                  {stamp(latest.createdAt)}
                </ExternalLink>
              )}
              <p className="muted">
                自動取得の最終成功　{stamp(success)}
                {provider === "rss"
                  ? "　予備RSS（更新目安40分以上）"
                  : provider === "teapawt"
                    ? "　予備経路（teapawt）"
                    : provider === "fx"
                      ? "　FxTwitter v2"
                      : ""}
                {retryAt > now && "　再試行 " + stamp(retryAt)}
              </p>
            </article>
          );
        })}
      </div>
      <SubmissionForm id="status" button="取り込む" onSubmit={onStatus}>
        <label>
          公式投稿を追加
          <input
            name="url"
            type="url"
            placeholder="https://x.com/…/status/…"
            required
          />
        </label>
      </SubmissionForm>
    </section>
  );
}

function sourceWarning(sources, now) {
  const warnings = sources.filter(
    (source) =>
      source.error ||
      source.failures ||
      !source.success ||
      now - Date.parse(source.success) >
        (source.provider === "fx" ? 180_000 : 900_000),
  );
  if (!warnings.length) return "";
  return (
    "情報の反映が遅れている可能性があります。公式投稿もご確認ください。 " +
    warnings
      .map((source) =>
        (
          "@" +
          source.account +
          " " +
          (source.error || (source.failures ? "予備経路を利用中" : ""))
        ).trim(),
      )
      .join(" ")
  );
}

export function Dashboard({
  data,
  refreshing,
  onRefresh,
  onReport,
  onStatus,
  error,
  now = Date.now(),
}) {
  const [date, setDate] = useState("");
  const sectionRef = useRef(null);
  const day = data?.days.find((day) => day.date === date) ?? data?.days[0];
  const notice =
    error || (data ? sourceWarning(data.sources, now) : "営業情報を確認中…");

  function selectFromWeek(date) {
    setDate(date);
    sectionRef.current.scrollIntoView();
  }

  return (
    <>
      <header>
        <div className="bar">
          <h1>
            <span aria-hidden="true">✶</span> 六等星予報
          </h1>
          <small>調布　/　非公式</small>
          <button
            id="refresh"
            type="button"
            disabled={refreshing}
            onClick={onRefresh}
          >
            ↻　更新
          </button>
        </div>
      </header>
      <main>
        <div id="notice" role="status">
          {notice}
        </div>
        {data && (
          <>
            <Today day={data.days[0]} now={now} />
            <div className="grid">
              <Week days={data.days} onSelectDate={selectFromWeek} />
              <Trip
                days={data.days}
                day={day}
                onSelectDate={setDate}
                reports={data.reports}
                now={now}
                sectionRef={sectionRef}
              />
            </div>
            <Reports reports={data.reports} now={now} onReport={onReport} />
            <Sources sources={data.sources} now={now} onStatus={onStatus} />
          </>
        )}
      </main>
      <footer>
        六等星予報　 ✶　日本時間・朝6時に日付切替
        <br />
        非公式の予測です。来店前に店舗の最新案内をご確認ください。
      </footer>
    </>
  );
}
