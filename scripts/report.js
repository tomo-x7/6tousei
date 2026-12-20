// Re-render an evaluation without touching the source data or invoking AI.
import { readFileSync } from "node:fs";
const { warnings, summary, details } = JSON.parse(
  readFileSync(process.argv[2] ?? "private/report.json", "utf8"),
);
const when = (h) => (h === "afterPrep" ? "準備投稿直後" : h + "時");
const clock = (m) =>
  m == null ? "—" : Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0");
const models = ["baseline", "prep", "ai"];
const measures = { start: "開店", signup: "記帳", open: "営業", menu: "品名" };
const lines = [
  "# 六等星予報　時系列検証",
  "",
  ...warnings.map((w) => "- " + w),
  "",
  "時刻の評価は告知時刻や記帳開始の投稿を基準にした平均絶対誤差です。分数が小さいほど予測が近いことを示します。営業と品名は正答率です。全方式で予測できた共通事例だけを比べます。",
  "",
  "準備なし・正規表現・AI優先の順に保留件数を表示します。AI解析がない場合、AI優先欄は正規表現と同じ計算です。初期値の設定に参照した日は独立した検証例として扱えません。",
];
for (const split of ["holdout", "tune"]) {
  const group = summary[split];
  if (!group) continue;
  const rows = details.filter((r) => r.split === split);
  lines.push(
    "",
    "## " +
      (split === "holdout" ? "後半の評価" : "前半の調整") +
      "　" +
      group.days +
      "日",
    "",
  );
  if (!rows.length) continue;
  lines.push(
    rows[0].actual.date + " 〜 " + rows.at(-1).actual.date,
    "",
    "|時点|項目|共通件数|準備なし|正規表現|AI優先|保留件数|",
    "|---|---|---:|---:|---:|---:|---:|",
  );
  for (const key of Object.keys(measures))
    for (const h of ["afterPrep", 21, 18, 12]) {
      const stat = group[h][key];
      if (!stat.eligible) continue;
      const scores = models.map((m) => stat[m].common);
      lines.push(
        "|" +
          [
            when(h),
            measures[key],
            scores[0].n,
            ...scores.map((s) =>
              s.n
                ? s.maeMinutes != null
                  ? s.maeMinutes + "分"
                  : s.hitPct + "%"
                : "—",
            ),
            models.map((m) => stat[m].abstained).join(" / "),
          ].join("|") +
          "|",
      );
    }
  lines.push(
    "",
    "### 準備投稿直後の内訳（日本時間）",
    "",
    "|営業日|投稿時刻|項目|準備なし|正規表現|AI優先|照合先|",
    "|---|---|---|---:|---:|---:|---:|",
  );
  for (const r of rows.filter((r) => r.hour === "afterPrep"))
    for (const k of ["start", "signup"]) {
      if (r.skip[k]) continue;
      lines.push(
        "|" +
          [
            r.actual.date,
            new Date(Date.parse(r.at) + 9 * 3600000)
              .toISOString()
              .slice(11, 16),
            measures[k],
            ...models.map((m) => clock(r.predictions[m][k])),
            clock(r.actual[k]),
          ].join("|") +
          "|",
      );
    }
}
console.log(lines.join("\n"));
