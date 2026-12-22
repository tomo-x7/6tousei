import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

const dashboardKey = ["dashboard"];

async function request(path, { payload, signal } = {}) {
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

async function fetchDashboard({ client, signal }) {
  const cached = client.getQueryData(dashboardKey);
  const search = cached?.version
    ? "?" + new URLSearchParams({ since: cached.version })
    : "";
  const next = await request("dashboard" + search, { signal });

  if (!next.health) return next;

  const health = new Map(next.health.map((entry) => [entry.account, entry]));
  return {
    ...cached,
    version: next.version,
    sources: cached.sources.map((source) => ({
      ...source,
      ...health.get(source.account),
    })),
  };
}

export function useDashboard() {
  return useQuery({
    queryKey: dashboardKey,
    queryFn: fetchDashboard,
    refetchInterval: 30_000,
    retry: false,
  });
}

export function useDashboardActions() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: dashboardKey });

  const report = useMutation({
    mutationFn: (payload) => request("report", { payload }),
    onSuccess: refresh,
  });

  const status = useMutation({
    mutationFn: (payload) => request("status", { payload }),
    onSuccess: refresh,
  });

  return { onReport: report.mutateAsync, onStatus: status.mutateAsync };
}
