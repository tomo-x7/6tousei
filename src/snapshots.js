import { blockForecast } from "../public/train.js";

// Bump when the forecast algorithm or calibration changes.
export const modelName = (useAI) => (useAI ? "v1-ai" : "v1-rules");

export async function saveForecast(db, value, model, now) {
  const days = value.days.map(
    ({
      date,
      status,
      score,
      start,
      signup,
      end,
      menu,
      estimatedStart,
      estimatedSignup,
      signupStatus,
      calls,
    }) => ({
      date,
      status,
      score,
      start,
      signup,
      end,
      menu,
      estimatedStart,
      estimatedSignup,
      signupStatus,
      calls,
    }),
  );
  const blocks = blockForecast(days[0], value.reports, now);
  await db
    .prepare(
      "INSERT OR IGNORE INTO forecast_log(capturedAt,version,model,days,blocks) VALUES(?,?,?,?,?)",
    )
    .bind(
      now,
      value.version,
      model,
      JSON.stringify(days),
      JSON.stringify(blocks),
    )
    .run();
}

// Skip expensive history reads if no data has changed since the last checkpoint.
export async function needsForecast(db, model, now) {
  const {
    results: [row],
  } = await db
    .prepare(
      "SELECT revision, (SELECT version FROM forecast_log ORDER BY id DESC LIMIT 1) AS version FROM changeset WHERE id=?",
    )
    .bind(1)
    .all();
  if (!row.version) return true;
  const [revision, slot] = row.version.split("-");
  return (
    !row.version.endsWith("-" + model) ||
    Number(revision) !== row.revision ||
    Math.floor(Number(slot) / 12) !== Math.floor(now / 3600000)
  );
}
