import { ArrowRight, ChevronDown, Radio, TrainFront } from "lucide-react";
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

function TimingDistributions({ values }) {
  if (!values) return null;
  const charts = [
    ["開店", values.start],
    ["記帳", values.signup],
  ].filter(([, value]) => value);
  if (!charts.length) return null;

  const peak = Math.max(0.01, ...charts.flatMap(([, value]) => value.bins));
  return (
    <details className="timing-distributions">
      <summary>
        準備投稿前の時間帯別の見込み
        <ChevronDown className="chevron" size={16} aria-hidden="true" />
      </summary>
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
                const likely = likelyHours.some(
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
                  <span key={at} role="listitem" title={text} aria-label={text}>
                    <i
                      className={likely ? "likely" : undefined}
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
            {likelyHours.length > 0 && (
              <small>
                集中する時間帯{" "}
                {likelyHours
                  .map((range) => time(range.from) + "〜" + time(range.to))
                  .join(" ／ ")}
              </small>
            )}
          </figure>
        ),
      )}
    </details>
  );
}

function Today({ day, now }) {
  const latest = day.calls.at(-1);
  return (
    <section className="today" aria-labelledby="today-heading">
      <div className="today-top">
        <div>
          <p className="today-date">本日 {dateLabel(day.date)}</p>
          <h2 id="today-heading">{outlook(day)}</h2>
        </div>
        {Number.isFinite(day.openProbability) && (
          <dl className="probability">
            <dt>推定営業確率</dt>
            <dd>
              {day.openProbability}
              <small>%</small>
            </dd>
          </dl>
        )}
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
          {day.startRange && (
            <dd className="timing-range">
              準備投稿後の目安 {time(day.startRange.from)}〜
              {time(day.startRange.to)}
            </dd>
          )}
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
        {day.menu && <p className="today-menu">{day.menu}</p>}
        <TimingDistributions values={day.timingDistributions} />
        {(day.reason || day.links.length > 0) && (
          <details className="today-evidence">
            <summary>
              予報の根拠{" "}
              <ChevronDown className="chevron" size={16} aria-hidden="true" />
            </summary>
            <Evidence day={day} />
          </details>
        )}
      </div>
    </section>
  );
}

function Week({ days, onSelectDate }) {
  return (
    <section className="week" aria-labelledby="week-heading">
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
            <span className="week-status">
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
            {day.menu && <p className="week-menu">{day.menu}</p>}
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
    </section>
  );
}

export function ForecastView({ days, now, onSelectDate, onOpenSources }) {
  return (
    <div className="forecast-grid">
      <div className="view-stack">
        <Today day={days[0]} now={now} />
        <Week days={days} onSelectDate={onSelectDate} />
      </div>
      <aside className="forecast-sidebar" aria-label="関連する画面">
        <button type="button" onClick={() => onSelectDate(days[0].date)}>
          <TrainFront size={20} aria-hidden="true" />
          今日の終電を確認
          <ArrowRight size={17} aria-hidden="true" />
        </button>
        <button type="button" onClick={onOpenSources}>
          <Radio size={20} aria-hidden="true" />
          公式投稿を見る
          <ArrowRight size={17} aria-hidden="true" />
        </button>
      </aside>
    </div>
  );
}
