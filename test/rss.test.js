import test from "node:test";
import assert from "node:assert/strict";
import { recover, parseFeed } from "../scripts/rss.js";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
const account = "menya6tousei";
const ms = Date.now() - 120 * 86400000;
const id = String(BigInt(ms - 1288834974657) << 22n);
const item = `<item><title>test</title><dc:creator>@${account}</dc:creator><description><![CDATA[<p>記帳<br>
開始 &amp; 営業</p>]]></description><pubDate>${new Date(ms).toUTCString()}</pubDate><guid isPermaLink="false">${id}</guid><link>https://teapawt.net/${account}/status/${id}</link></item>`;
test("120日前のRSS投稿も取り込み、返信と重複を除く", () => {
  assert.equal(parseFeed(account, item + item).length, 1);
  assert.equal(parseFeed(account, item)[0].text, "記帳\n開始 & 営業");
  for (const bad of ["R to @a: reply", "Pinned: test", "RT by @abc"])
    assert.throws(() => parseFeed(account, item.replace("test", bad)));
  for (const bad of [
    item.replace("@" + account, "@other"),
    item.replace("status/", "status/3"),
    item.replace("GMT", "invalid"),
  ])
    assert.throws(() => parseFeed(account, bad));
});
test("RSSで復旧しても主経路のバックオフを維持し、再取得を抑える", async (t) => {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of readdirSync("migrations").sort())
    sqlite.exec(readFileSync("migrations/" + name, "utf8"));
  sqlite.exec(
    "INSERT INTO sync(account,failures,retryAt) VALUES('menya6tousei',5,123)",
  );
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            all: () => ({ results: sqlite.prepare(sql).all(...args) }),
            run: () => ({ meta: sqlite.prepare(sql).run(...args) }),
          };
        },
      };
    },
  };
  const f = t.mock.method(globalThis, "fetch", async () => new Response(item));
  await recover(db, account);
  sqlite.exec("UPDATE sync SET success=NULL");
  await recover(db, account);
  assert.equal(f.mock.callCount(), 1);
  assert.equal(sqlite.prepare("select retryAt from sync").get().retryAt, 123);
  assert.equal(
    sqlite.prepare("select newCount from poll_log").get().newCount,
    1,
  );
  assert.equal(sqlite.prepare("select id from posts").get().id, id);
  sqlite.exec("UPDATE poll_log SET retryAt=0");
  await recover(db, account);
  assert.equal(
    sqlite
      .prepare("SELECT newCount FROM poll_log ORDER BY id DESC LIMIT 1")
      .get().newCount,
    0,
  );
});
