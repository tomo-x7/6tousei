import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { member } from "../src/auth.js";
import worker from "../src/worker.js";
import { sync, accounts, statusURL, validReport } from "../src/store.js";

test("Access protects assets and APIs by default", async () => {
  for (const path of ["/", "/api/dashboard", "/train.js"]) {
    const r = await worker.fetch(
      new Request("https://example.org" + path, {
        headers: { "Cf-Access-Jwt-Assertion": "fake" },
      }),
      { LOCAL: "true", ACCESS_TEAM: "test", ACCESS_AUD: "test" },
    );
    assert.equal(r.status, 403);
  }
  const req = new Request("http://localhost/");
  assert.equal(await member(req, {}), null);
  assert.equal(await member(req, { LOCAL: "true" }), "local");
  assert.equal(
    (
      await worker.fetch(
        new Request("http://localhost/api/report", { method: "POST" }),
        { LOCAL: "true" },
      )
    ).status,
    403,
  );
});
test("Only official X URLs and recent service-day reports", () => {
  assert.deepEqual(statusURL("https://x.com/menya6tousei/status/123?s=20"), [
    accounts[0],
    "123",
  ]);
  for (const url of [
    "https://x.com/other/status/1",
    "https://x.com.evil/menya6tousei/status/1",
  ])
    assert.equal(statusURL(url), null);
  const p = { date: "2026-12-19", minute: 1500, block: "A" };
  const now = Date.parse("2026-12-20T01:05:00+09:00");
  assert.ok(validReport(p, now));
  for (const delta of [
    { minute: 1510 },
    { block: "AA" },
    { date: "2026-12-15" },
  ])
    assert.ok(!validReport({ ...p, ...delta }, now));
});
test("D1 sync is idempotent, keeping history and last success on failure", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            all: () => ({ results: sqlite.prepare(sql).all(...params) }),
            run: () => sqlite.prepare(sql).run(...params),
          };
        },
        run: () => sqlite.prepare(sql).run(),
      };
    },
    batch: (ops) => ops.map((op) => op.run()),
  };
  for (let i = 0; i < 2; i++)
    await sync(db, {}, async (account) => [
      { id: account, account, text: "例", createdAt: new Date().toISOString() },
    ]);
  await sync(db, {}, async () => {
    throw Error();
  });
  assert.equal(sqlite.prepare("select count(*) n from posts").get().n, 2);
  assert.equal(
    sqlite
      .prepare(
        "select count(*) n from sync where success is not null and error is not null",
      )
      .get().n,
    2,
  );
});

test("Access validates signature, audience, issuer and expiration with local test keys", async (t) => {
  const { generateKeyPair, exportJWK, SignJWT } = await import("jose");
  const pair = await generateKeyPair("RS256");
  const jwk = await exportJWK(pair.publicKey);
  const issuer = "https://offline.cloudflareaccess.com";
  const env = { ACCESS_TEAM: "offline", ACCESS_AUD: "rokutosei" };
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), issuer + "/cdn-cgi/access/certs");
    return Response.json({ keys: [{ ...jwk, kid: "key" }] });
  });
  async function check(override = {}, key = pair.privateKey) {
    const token = await new SignJWT({
      iss: issuer,
      aud: env.ACCESS_AUD,
      sub: "member",
      exp: Math.floor(Date.now() / 1000) + 300,
      ...override,
    })
      .setProtectedHeader({ alg: "RS256", kid: "key" })
      .sign(key);
    return member(
      new Request("https://example.org", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env,
    );
  }
  assert.equal(await check(), "member");
  for (const fields of [
    { aud: "other" },
    { iss: "other" },
    { exp: 1 },
    { sub: "" },
  ])
    assert.equal(await check(fields), null);
  assert.equal(
    await check({}, (await generateKeyPair("RS256")).privateKey),
    null,
  );
});
