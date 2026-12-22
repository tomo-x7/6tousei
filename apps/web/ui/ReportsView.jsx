import { useState } from "react";
import { Soup } from "lucide-react";
import { dateLabel, time } from "./presentation.jsx";
import { SubmissionForm } from "./SubmissionForm.jsx";

export function ReportsView({ reports, now, onReport }) {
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
    <div className="secondary-view">
      <h2 className="view-title">着丼記録</h2>
      <section className="card">
        <h3>着丼を記録する</h3>
        <p className="hint">
          過去48時間以内の時刻を入力できます。同じ営業日の再投稿で、自分の記録を上書きします。
        </p>
        <SubmissionForm button="記録する" onSubmit={report}>
          <div className="field-grid report-fields">
            <label className="field">
              着丼した日
              <input
                name="date"
                type="date"
                required
                defaultValue={initialTime.slice(0, 10)}
              />
            </label>
            <label className="field">
              ブロック
              <select name="block">
                {Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (block) => (
                  <option key={block}>{block}</option>
                ))}
              </select>
            </label>
            <label className="field">
              着丼時刻
              <input
                name="time"
                type="time"
                required
                defaultValue={initialTime.slice(11, 16)}
              />
            </label>
          </div>
        </SubmissionForm>
      </section>
      <section className="card">
        <h3>最近の着丼</h3>
        {reports.length ? (
          <ul className="reports-list">
            {reports.slice(0, 6).map(({ date, block, minute }, index) => (
              <li key={index}>
                <span className="report-icon">
                  <Soup size={19} aria-hidden="true" />
                </span>
                <strong>{block}枠</strong>
                <span className="report-date">{dateLabel(date)}</span>
                <time>{time(minute)}</time>
              </li>
            ))}
          </ul>
        ) : (
          <p className="hint">まだ記録はありません。</p>
        )}
      </section>
    </div>
  );
}
