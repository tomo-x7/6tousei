import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
let dir;
function execute(sql) {
  dir ??= mkdtempSync(join(tmpdir(), "rokutosei-"));
  const file = join(dir, "batch.sql");
  writeFileSync(file, sql, { mode: 0o600 });
  const args = ["d1", "execute", "DB", "--local", "--json", "--file", file];
  if (process.env.LOCAL_STATE)
    args.push("--persist-to", process.env.LOCAL_STATE);
  return JSON.parse(
    execFileSync("node_modules/.bin/wrangler", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 32 * 1024 * 1024,
    }),
  );
}
// Only static SQL from store.js is allowed. Encode all external text as UTF-8
// hex literals so that neither SQL nor the CLI can interpret it as syntax.
const localDB = {
  prepare(sql) {
    return {
      sql,
      bind(...params) {
        let n = 0;
        const query = sql.replaceAll("?", () => {
          const p = params[n++];
          if (Number.isSafeInteger(p)) return String(p);
          return p === null
            ? "NULL"
            : "CAST(X'" + Buffer.from(p).toString("hex") + "' AS TEXT)";
        });
        return {
          sql: query,
          run: () => execute(query + ";")[0],
          all: () => execute(query + ";")[0],
        };
      },
    };
  },
  batch(ops) {
    execute(ops.map((op) => op.sql + ";").join("\n"));
  },
};
// Remote D1 query API uses bound parameters. Do not expose a VM listener.
async function query(sql, params) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    D1_ID: id,
    CLOUDFLARE_API_TOKEN: token,
  } = process.env;
  if (
    !/^[0-9a-f]{32}$/i.test(account) ||
    !/^[0-9a-f-]{36}$/i.test(id) ||
    !token
  )
    throw Error("Cloudflare の接続設定が不足しています");
  const r = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" +
      account +
      "/d1/database/" +
      id +
      "/query",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sql, params }),
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    },
  );
  if (!r.ok) throw Error("D1 HTTP " + r.status);
  const body = await r.json();
  if (!body.success || !body.result?.[0]?.success)
    throw Error("D1 query failed");
  return body.result[0];
}
const remoteDB = {
  prepare(sql) {
    return {
      all: () => query(sql, []),
      bind(...params) {
        return { run: () => query(sql, params), all: () => query(sql, params) };
      },
    };
  },
  async batch(ops) {
    for (const op of ops) await op.all();
  },
};

export const database = (remote) => (remote ? remoteDB : localDB);
export function close() {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
}
