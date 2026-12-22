import { useEffect, useState } from "react";
import { ChevronDown, Clock3 } from "lucide-react";
import { train } from "@rokutosei/train";
import { dateLabel, time } from "./presentation.jsx";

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

export function TrainView({ days, day, onSelectDate, reports, now }) {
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
    <div className="secondary-view">
      <h2 className="view-title">終電チェック</h2>
      <div className="card">
        <div className="view-stack">
          <label className="field">
            営業日
            <select
              value={day.date}
              onChange={(event) => onSelectDate(event.target.value)}
            >
              {days.map((option) => (
                <option key={option.date} value={option.date}>
                  {dateLabel(option.date)}　{time(option.start)}
                  {option.start != null && option.estimatedStart ? "頃" : ""}
                </option>
              ))}
            </select>
          </label>
          <div className="field-grid">
            <label className="field">
              終電時刻
              <input
                name="train"
                type="time"
                required
                value={settings.train}
                onChange={update}
              />
            </label>
            <label className="field">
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
            <label className="field">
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
        </div>
        <p className="hint">
          設定は端末に保存されます。午前0時〜5時台の終電は翌日扱いです。
        </p>
      </div>
      {result ? (
        <TrainResult {...result} />
      ) : (
        <p className="notice" role="status">
          有効な時刻と0〜180分の値を入力してください。
        </p>
      )}
    </div>
  );
}

function TrainResult({ last, note, rows }) {
  return (
    <section className="card" aria-label="終電の試算結果">
      <div className="train-result" aria-live="polite">
        <Clock3 size={22} aria-hidden="true" />
        <div>
          <h3>
            {last ? (
              <>
                目安は <strong>{last}枠</strong> まで
              </>
            ) : rows.length ? (
              "余裕を持てる枠なし"
            ) : (
              "試算できません"
            )}
          </h3>
          <p>{note}</p>
        </div>
      </div>
      {rows.length > 0 && (
        <details className="result-details">
          <summary>
            枠ごとの時刻を見る{" "}
            <ChevronDown className="chevron" size={17} aria-hidden="true" />
          </summary>
          <div
            className="table-scroll"
            tabIndex="0"
            role="region"
            aria-label="枠ごとの時刻"
          >
            <table>
              <thead>
                <tr>
                  <th scope="col">枠</th>
                  <th scope="col">呼出</th>
                  <th scope="col">着丼</th>
                  <th scope="col">駅着</th>
                  <th scope="col">遅い側の駅着</th>
                  <th scope="col">終電目安</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.block}>
                    <th scope="row">{row.block}</th>
                    <td>{time(row.call)}</td>
                    <td>{time(row.bowl)}</td>
                    <td>{time(row.arrival)}</td>
                    <td>{time(row.lateArrival)}</td>
                    <td className={row.safe ? "safe" : "unsafe"}>
                      {row.safe ? "間に合う" : "厳しい"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}
