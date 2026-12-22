import { useDashboard, useDashboardActions } from "../data/dashboard.js";
import { Dashboard } from "./Dashboard.jsx";

export function App() {
  const { data, dataUpdatedAt, error, isFetching, refetch } = useDashboard();
  const actions = useDashboardActions();

  return (
    <Dashboard
      data={data}
      error={error?.message}
      refreshing={isFetching}
      now={dataUpdatedAt || undefined}
      onRefresh={() => refetch()}
      {...actions}
    />
  );
}
