import { useCallback, useEffect, useRef, useState } from "react";
import { Dashboard } from "./Dashboard.jsx";

async function api(path, { payload, signal } = {}) {
  const response = await fetch("/api/" + path, {
    signal,
    ...(payload && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body)
    throw new Error(
      body?.error || "取得できません。ログイン状態をご確認ください。",
    );
  return body;
}

export function App() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const request = useRef(null);
  const version = useRef(null);

  const load = useCallback(async (background = false) => {
    if (background && request.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setRefreshing(true);

    try {
      const params =
        background && version.current
          ? "?" + new URLSearchParams({ since: version.current })
          : "";
      const next = await api("dashboard" + params, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      version.current = next.version;
      setData((previous) =>
        next.health
          ? {
              ...previous,
              sources: previous.sources.map((source) => ({
                ...source,
                ...next.health.find((item) => item.account === source.account),
              })),
            }
          : next,
      );
      setError("");
    } catch (err) {
      if (!controller.signal.aborted)
        setError(err.message + "　表示中の情報は古い可能性があります。");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    function checkVisible() {
      if (!document.hidden) void load(true);
    }

    void load();
    const timer = setInterval(checkVisible, 30_000);
    document.addEventListener("visibilitychange", checkVisible);
    return () => {
      request.current?.abort();
      request.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", checkVisible);
    };
  }, [load]);

  async function submit(path, payload) {
    await api(path, { payload });
    await load();
  }

  return (
    <Dashboard
      data={data}
      error={error}
      refreshing={refreshing}
      onRefresh={() => load()}
      onReport={(payload) => submit("report", payload)}
      onStatus={(payload) => submit("status", payload)}
    />
  );
}
