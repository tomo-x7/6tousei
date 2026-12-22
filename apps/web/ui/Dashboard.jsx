import { useEffect, useRef, useState } from "react";
import {
  Asterisk,
  Soup,
  CalendarDays,
  CircleAlert,
  Radio,
  RefreshCw,
  TrainFront,
} from "lucide-react";
import { ForecastView } from "./ForecastView.jsx";
import { ReportsView } from "./ReportsView.jsx";
import { SourcesView } from "./SourcesView.jsx";
import { TrainView } from "./TrainView.jsx";
import { staleSources } from "./presentation.jsx";

const navigation = [
  { id: "forecast", label: "予報", icon: CalendarDays },
  { id: "train", label: "終電", icon: TrainFront },
  { id: "reports", label: "着丼記録", icon: Soup },
  { id: "sources", label: "公式投稿", icon: Radio },
];

export function Dashboard({
  data,
  refreshing,
  onRefresh,
  onReport,
  onStatus,
  error,
  now = Date.now(),
}) {
  const [view, setView] = useState("forecast");
  const [date, setDate] = useState("");
  const mainRef = useRef(null);
  const moved = useRef(false);
  const day = data?.days.find((item) => item.date === date) ?? data?.days[0];
  const delayed = data ? staleSources(data.sources, now) : [];

  useEffect(() => {
    if (!moved.current) return;
    mainRef.current.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [view]);

  function navigate(next) {
    moved.current = true;
    setView(next);
  }

  function selectFromForecast(date) {
    setDate(date);
    navigate("train");
  }

  return (
    <>
      <header className="app-header">
        <div className="shell header-content">
          <div className="brand">
            <div className="brand-icon">
              <Asterisk size={27} strokeWidth={2.6} aria-hidden="true" />
            </div>
            <div>
              <h1>六等星予報</h1>
              <p>麺屋六等星 · 調布</p>
            </div>
          </div>
          <nav className="app-nav" aria-label="画面メニュー">
            {navigation.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => navigate(id)}
                aria-current={view === id ? "page" : undefined}
              >
                <Icon size={20} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </nav>
          <button
            className="refresh"
            type="button"
            disabled={refreshing}
            onClick={onRefresh}
            aria-label="予報を更新"
          >
            <RefreshCw
              className={refreshing ? "spinning" : ""}
              size={17}
              aria-hidden="true"
            />
            <span>更新</span>
          </button>
        </div>
      </header>
      <main className="shell app-main" ref={mainRef} tabIndex="-1">
        <div role="status">
          {(error || (delayed.length > 0 && view !== "sources")) && (
            <div className="notice">
              <CircleAlert size={20} aria-hidden="true" />
              <div>
                {error ? (
                  <>
                    {error}
                    {data && "　表示中の情報は古い可能性があります。"}
                  </>
                ) : (
                  <>
                    投稿の反映が遅れています。
                    <button
                      className="notice-link"
                      type="button"
                      onClick={() => navigate("sources")}
                    >
                      公式投稿を確認
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
        {data ? (
          <>
            <div hidden={view !== "forecast"}>
              <ForecastView
                days={data.days}
                now={now}
                delayed={delayed.length > 0}
                onSelectDate={selectFromForecast}
                onOpenSources={() => navigate("sources")}
              />
            </div>
            <div hidden={view !== "train"}>
              <TrainView
                days={data.days}
                day={day}
                onSelectDate={setDate}
                reports={data.reports}
                now={now}
              />
            </div>
            <div hidden={view !== "reports"}>
              <ReportsView
                reports={data.reports}
                now={now}
                onReport={onReport}
              />
            </div>
            <div hidden={view !== "sources"}>
              <SourcesView
                sources={data.sources}
                now={now}
                onStatus={onStatus}
              />
            </div>
          </>
        ) : !error ? (
          <div className="card empty-view" role="status">
            <RefreshCw className="spinning" size={23} aria-hidden="true" />
            営業情報を確認中…
          </div>
        ) : (
          <button
            className="button primary"
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
          >
            もう一度読み込む
          </button>
        )}
      </main>
      <footer className="shell app-footer">
        <strong>六等星予報</strong>
        <p>
          非公式の予報です。来店前に店舗の最新案内をご確認ください。
          <br />
          営業日は日本時間の朝6時に切り替わります。
        </p>
      </footer>
    </>
  );
}
