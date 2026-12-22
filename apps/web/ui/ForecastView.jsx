import {
  ArrowRight,
  CalendarDays,
  ChevronDown,
  Radio,
  TrainFront,
} from "lucide-react";
import { dateLabel, ExternalLink, time, TimeValue } from "./presentation.jsx";

function outlook(day) {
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

function Evidence({ day }) {
  return (
    <div className="evidence">
      <p>{day.reason}</p>
      {day.links.length > 0 && (
        <div className="evidence-links">
          {day.links.map((url, index) => (
            <ExternalLink key={url} href={url}>
              根拠の投稿 {index + 1}
            </ExternalLink>
          ))}
        </div>
      )}
    </div>
  );
}

function Today({ day, now }) {
  const latest = day.calls.at(-1);
  return (
    <section className="today" aria-labelledby="today-heading">
      <div className="today-top">
        <div>
          <p className="today-date">
            <CalendarDays size={16} aria-hidden="true" /> 本日{" "}
            {dateLabel(day.date)}
          </p>
          <h2 id="today-heading">{outlook(day)}</h2>
          {Number.isFinite(day.openProbability) && (
            <p className="probability">
              推定営業確率 <strong>{day.openProbability}%</strong>
            </p>
          )}
        </div>
        <img src="/bowl.svg" alt="" width="420" height="285" />
      </div>
      <dl className="today-metrics">
        <div>
          <dt>{signupLabel(day, now)}</dt>
          <dd>
            {["free", "closed"].includes(day.signupStatus) ? (
              "—"
            ) : (
              <TimeValue minutes={day.signup} estimated={day.estimatedSignup} />
            )}
          </dd>
        </div>
        <div>
          <dt>{day.end == null ? "開店" : "開店 〜 終了"}</dt>
          <dd>
            <TimeValue minutes={day.start} estimated={day.estimatedStart} />
            {day.end != null && " – " + time(day.end)}
          </dd>
        </div>
        {latest && (
          <div>
            <dt>最新の呼び出し</dt>
            <dd>
              {latest.block}枠 <small>{time(latest.minute)}</small>
            </dd>
          </div>
        )}
      </dl>
      <div className="today-details">
        <p className="today-menu">{day.menu || "メニュー未発表"}</p>
        <Evidence day={day} />
      </div>
    </section>
  );
}

function Week({ days, onSelectDate }) {
  return (
    <section className="card week" aria-labelledby="week-heading">
      <h2 id="week-heading">週間予報</h2>
      <div className="week-columns week-labels" aria-hidden="true">
        <span>営業日</span>
        <span>見込み</span>
        <span>記帳</span>
        <span>開店</span>
      </div>
      {days.map((day) => (
        <details className="week-day" key={day.date}>
          <summary className="week-columns">
            <b>{dateLabel(day.date)}</b>
            <span className="week-status" data-status={day.status}>
              {Number.isFinite(day.openProbability)
                ? day.openProbability + "%"
                : day.status === "unknown" && day.score != null
                  ? day.score + "点"
                  : outlook(day)}
            </span>
            <span>
              <TimeValue minutes={day.signup} estimated={day.estimatedSignup} />
            </span>
            <span>
              <TimeValue minutes={day.start} estimated={day.estimatedStart} />
            </span>
            <ChevronDown className="chevron" size={17} aria-hidden="true" />
          </summary>
          <div className="week-detail">
            <p className="week-menu">{day.menu || "メニュー未発表"}</p>
            <Evidence day={day} />
            <button
              className="text-button"
              type="button"
              onClick={() => onSelectDate(day.date)}
            >
              この日の終電を確認 <ArrowRight size={16} aria-hidden="true" />
            </button>
          </div>
        </details>
      ))}
      <p className="hint">
        ％は当日の推定営業確率、点数は観測した営業傾向の目安です。時刻の「頃」は推定です。
      </p>
    </section>
  );
}

export function ForecastView({
  days,
  now,
  delayed,
  onSelectDate,
  onOpenSources,
}) {
  return (
    <div className="forecast-grid">
      <div className="view-stack">
        <Today day={days[0]} now={now} />
        <Week days={days} onSelectDate={onSelectDate} />
      </div>
      <aside className="forecast-sidebar">
        <section className="card shortcut">
          <div className="shortcut-icon">
            <TrainFront size={22} aria-hidden="true" />
          </div>
          <h2>終電まで何枠？</h2>
          <p>呼び出し予報と駅までの時間から、間に合いそうな枠を試算します。</p>
          <button
            className="button primary"
            type="button"
            onClick={() => onSelectDate(days[0].date)}
          >
            今日の終電を確認 <ArrowRight size={17} aria-hidden="true" />
          </button>
        </section>
        <section className="card shortcut">
          <div className="shortcut-icon">
            <Radio size={22} aria-hidden="true" />
          </div>
          <h2>公式投稿</h2>
          <p>
            {delayed
              ? "取得に遅れが出ているアカウントがあります。"
              : "店舗と呼び出しアカウントの最新情報を確認できます。"}
          </p>
          <button className="text-button" type="button" onClick={onOpenSources}>
            最新の投稿を見る <ArrowRight size={16} aria-hidden="true" />
          </button>
        </section>
      </aside>
    </div>
  );
}
