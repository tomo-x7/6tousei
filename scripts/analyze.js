// Explicit administrator action. The --local archive has its own counter and never connects to D1.
import { analyzeNext } from "../apps/worker/src/analysis.js";
import { database } from "./db.js";
const { CLOUDFLARE_ACCOUNT_ID: account, AI_TOKEN: token } = process.env;
const local = process.argv[2] === "--local";
const count = Number(process.argv[local ? 3 : 2]);
if (
  process.argv.length !== (local ? 4 : 3) ||
  !/^[a-f0-9]{32}$/i.test(account) ||
  !token ||
  !Number.isInteger(count) ||
  count < 1 ||
  count > 60
)
  throw Error("接続先とAI_TOKENを設定し、処理件数を1〜60で指定してください");
const client = {
  async run(model, input) {
    const r = await fetch(
      "https://api.cloudflare.com/client/v4/accounts/" +
        account +
        "/ai/run/" +
        model,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
        redirect: "error",
        signal: AbortSignal.timeout(45000),
      },
    );
    if (!r.ok) throw Error("AI HTTP " + r.status);
    const body = await r.json();
    if (!body.success) throw Error("Workers AI error");
    return body.result;
  },
};
if (local) {
  const { localRun } = await import("./local-analysis.js");
  await localRun(client, count);
} else
  for (let i = 0; i < count; i++) {
    const state = await analyzeNext(database(true), client);
    console.log(i + 1, state);
    if (state === "failed") process.exitCode = 1;
    if (!["ok", "skipped"].includes(state)) break;
  }
