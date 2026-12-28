import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { contextFor, inferPostEvents } from "../apps/worker/src/analysis.js";
import { database } from "./db.js";

const digest = (id) => createHash("sha256").update(id).digest("hex");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });

function seal(rows, publicKey) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify({ rows })),
    cipher.final(),
  ]);
  return {
    key: publicEncrypt({ key: publicKey, oaepHash: "sha256" }, key).toString(
      "base64",
    ),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: body.toString("base64"),
  };
}

function unseal(payload, privateKey) {
  const bytes = (field) => Buffer.from(payload[field], "base64");
  const key = privateDecrypt(
    { key: privateKey, oaepHash: "sha256" },
    bytes("key"),
  );
  const decipher = createDecipheriv("aes-256-gcm", key, bytes("iv"));
  decipher.setAuthTag(bytes("tag"));
  return JSON.parse(
    Buffer.concat([decipher.update(bytes("ciphertext")), decipher.final()]),
  );
}

function prepare(labelsFile, privatePath, requestPath) {
  const labels = read(labelsFile).rows.filter(
    (row) => row.grade === "reviewed",
  );
  if (!labels.length || labels.some(({ id }) => typeof id !== "string"))
    throw Error("実績ファイルを確認してください");
  let publicKey;
  try {
    publicKey = createPublicKey(readFileSync(privatePath));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    publicKey = pair.publicKey;
    writeFileSync(
      privatePath,
      pair.privateKey.export({ format: "pem", type: "pkcs8" }),
      {
        mode: 0o600,
        flag: "wx",
      },
    );
  }
  const encoded = publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64");
  const groups = new Map();
  const ordered = labels.filter(({ priority }) => priority === true);
  for (const row of labels) {
    if (row.priority === true) continue;
    if (!groups.has(row.stratum)) groups.set(row.stratum, []);
    groups.get(row.stratum).push(row);
  }
  const max = Math.max(
    0,
    ...Array.from(groups.values(), (rows) => rows.length),
  );
  for (let i = 0; i < max; i++) {
    for (const rows of groups.values()) if (rows[i]) ordered.push(rows[i]);
  }
  const keys = [...new Set(ordered.map(({ id }) => digest(id)))];
  const requests = [];
  for (let i = 0; i < keys.length; i += 20)
    requests.push({
      public_key: encoded,
      post_hashes: keys.slice(i, i + 20).join(","),
    });
  write(requestPath, requests);
  console.log(
    JSON.stringify({ requests: requests.length, posts: keys.length }),
  );
}

async function run(output) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    POST_HASHES,
    PUBLIC_KEY,
    AI_TOKEN,
    AI_PROXY_URL,
    AI_PROXY_BEARER,
  } = process.env;
  const token = AI_TOKEN || process.env.CLOUDFLARE_API_TOKEN;
  const proxy = AI_PROXY_URL != null;
  if (
    !/^[\da-f]{32}$/i.test(account) ||
    (proxy
      ? !/^http:\/\/127\.0\.0\.1:\d{1,5}\/evaluate$/.test(AI_PROXY_URL) ||
        !/^[\da-f]{64}$/.test(AI_PROXY_BEARER ?? "")
      : !token)
  )
    throw Error("接続設定が不足しています");
  const hashes = String(POST_HASHES ?? "").split(",");
  if (
    !hashes.length ||
    hashes.length > 20 ||
    hashes.some((value) => !/^[a-f\d]{64}$/.test(value))
  )
    throw Error("評価件数を1〜20件に指定してください");
  if (!/^[A-Za-z0-9+/=]{100,1024}$/.test(PUBLIC_KEY ?? ""))
    throw Error("公開鍵を確認してください");
  const publicKey = createPublicKey({
    key: Buffer.from(PUBLIC_KEY, "base64"),
    format: "der",
    type: "spki",
  });
  if (
    publicKey.asymmetricKeyType !== "rsa" ||
    ![2048, 3072, 4096].includes(publicKey.asymmetricKeyDetails.modulusLength)
  )
    throw Error("RSA公開鍵を確認してください");
  process.env.D1_ID ??= readFileSync("wrangler.jsonc", "utf8").match(
    /"database_id":\s*"([a-f\d-]+)"/i,
  )?.[1];
  const db = database(true);
  const query = async (sql, ...params) =>
    (
      await db
        .prepare(sql)
        .bind(...params)
        .all()
    ).results;
  const pending = new Set(hashes);
  const ids = [];
  for (let last = ""; pending.size;) {
    const batch = await query(
      "SELECT id FROM posts WHERE id>? ORDER BY id LIMIT 500",
      last,
    );
    for (const { id } of batch) if (pending.delete(digest(id))) ids.push(id);
    if (batch.length < 500) break;
    last = batch.at(-1).id;
  }
  const ai = {
    async run(model, input) {
      const response = await fetch(
        proxy
          ? AI_PROXY_URL
          : `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
          headers: {
            Authorization: "Bearer " + (proxy ? AI_PROXY_BEARER : token),
            "Content-Type": "application/json",
          },
          body: JSON.stringify(proxy ? { model, input } : input),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(Error("AI HTTP failure"), {
          resultStatus: "aiHttp" + response.status,
        });
      }
      const payload = await response.json();
      if (!payload.success)
        throw Object.assign(Error("AI API failure"), { resultStatus: "aiApi" });
      return payload.result;
    },
  };
  const rows = [];
  const failures = new Map();
  for (const id of ids) {
    try {
      const [post] = await query(
        "SELECT id,account,createdAt,text FROM posts WHERE id=?",
        id,
      );
      const previous = await query(
        "SELECT id,account,createdAt,text FROM posts WHERE account=? AND createdAt<? ORDER BY createdAt DESC LIMIT 8",
        post.account,
        post.createdAt,
      );
      const { events } = await inferPostEvents(
        ai,
        post,
        contextFor(post, previous),
      );
      rows.push({ id, events });
    } catch (error) {
      rows.push({ id, failed: true });
      const status =
        error?.resultStatus ??
        (error instanceof SyntaxError ||
        /invalid event|invalid analysis|invalid response/i.test(
          error?.message ?? "",
        )
          ? "invalidModelOutput"
          : "other");
      failures.set(status, (failures.get(status) ?? 0) + 1);
    }
  }
  write(output, seal(rows, publicKey));
  console.log(
    JSON.stringify({
      requested: hashes.length,
      found: ids.length,
      answered: rows.filter((row) => !row.failed).length,
      failures: Object.fromEntries(failures),
    }),
  );
}

function decrypt(privateKeyPath, output, sources) {
  const privateKey = readFileSync(privateKeyPath);
  const rows = new Map();
  for (const path of sources)
    for (const row of unseal(read(path), privateKey).rows) {
      if (!rows.has(row.id) || !row.failed) rows.set(row.id, row);
    }
  write(output, { rows: [...rows.values()] });
  console.log(JSON.stringify({ rows: rows.size }));
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === "prepare" && args.length === 3) prepare(...args);
  else if (command === "run" && args.length === 1) await run(...args);
  else if (command === "decrypt" && args.length >= 3)
    decrypt(args[0], args[1], args.slice(2));
  else
    throw Error(
      "evaluate-post-events.js prepare LABELS PRIVATE_KEY REQUESTS | run ENCRYPTED_OUTPUT | decrypt PRIVATE_KEY OUTPUT ENCRYPTED...",
    );
} catch {
  console.error(
    "イベント抽出の評価処理が失敗しました。入力・接続設定・権限を確認してください。",
  );
  process.exitCode = 1;
}
