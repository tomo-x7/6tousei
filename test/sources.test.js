import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchPosts,
  fetchStatus,
  normalizePhotoUrl,
} from "../apps/worker/src/sources.js";

const shop = "menya6tousei";
const calls = "oyobidashi6star";
const mirror = { SOURCE_MODE: "mirror" };
const feed = {
  SOURCE_MODE: "json",
  FEED_URL: "https://example.org/{account}.json",
  FEED_TOKEN: "secret",
};
const row = {
  account: shop,
  id: "9007199254740993",
  createdAt: "2025-01-02T00:15:00+09:00",
  text: "記帳始めます",
};
const link = (id) => `<a href="/${shop}/status/${id}">post</a>`;
function status(id, authorId = "1179402664754368512") {
  return Response.json({
    code: 200,
    tweet: {
      id,
      author: { screen_name: shop, id: authorId },
      text: row.text,
      created_timestamp: Date.parse(row.createdAt) / 1000,
    },
  });
}

test("定義外のアカウントや不正なURLへは通信しない", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", () => {});
  await assert.rejects(fetchPosts("other", mirror));
  await assert.rejects(fetchStatus(shop, "2?q"));
  await assert.rejects(
    fetchPosts(shop, { ...feed, FEED_URL: "http://example.org/{account}" }),
  );
  await assert.rejects(fetchPosts(shop, { SOURCE_MODE: "disabled" }));
  assert.equal(mock.mock.callCount(), 0);
});

test("JSONは許可した投稿のみを重複なくUTCに揃え、部分失敗を伝える", async (t) => {
  t.mock.method(globalThis, "fetch", (url, init) => {
    assert.equal(url, "https://example.org/menya6tousei.json");
    assert.equal(init.headers.Authorization, "Bearer secret");
    assert.equal(init.headers["User-Agent"], undefined);
    assert.equal(init.redirect, "error");
    return Response.json([
      row,
      row,
      { ...row, id: "99" },
      { ...row, id: 2 },
      { ...row, id: "3", createdAt: "2025-01-01" },
      { ...row, account: calls },
    ]);
  });
  const posts = await fetchPosts(shop, feed, new Set(["99"]));
  assert.deepEqual(posts, [{ ...row, createdAt: "2025-01-01T15:15:00.000Z" }]);
  assert.equal(posts.failedCount, 3);
});

test("ミラーで発見した未知の投稿を最大10件取得し、個別の障害では他の投稿を残す", async (t) => {
  const ids = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.headers.Authorization, undefined);
    if (url === "https://twstalker.com/" + shop) {
      return new Response(
        link(1) +
          link(2) +
          link(99).replace(shop, calls) +
          Array.from({ length: 12 }, (_, i) => link(i + 1)).join(""),
      );
    }
    const id = url.split("/").at(-1);
    ids.push(id);
    if (id === "2") return new Response(null, { status: 503 });
    return status(id);
  });
  const posts = await fetchPosts(shop, { ...feed, ...mirror }, new Set(["1"]));
  assert.deepEqual(
    ids,
    Array.from({ length: 10 }, (_, i) => String(i + 2)),
  );
  assert.equal(posts.failedCount, 1);
  assert.equal(posts.length, 9);
  assert.equal(posts[0].text, row.text);
  assert.equal(posts[0].createdAt, "2025-01-01T15:15:00.000Z");
});

test("既知の投稿だけなら取得成功、HTML変更や全件失敗はエラー", async (t) => {
  let html = link(1);
  t.mock.method(globalThis, "fetch", (url) =>
    url.startsWith("https://twstalker.com/")
      ? new Response(html)
      : status("1", "77"),
  );
  assert.deepEqual(await fetchPosts(shop, mirror, new Set(["1"])), []);
  await assert.rejects(fetchPosts(shop, mirror));
  html = "verification required";
  await assert.rejects(fetchPosts(shop, mirror));
});

test("単体取得は指定投稿と著者を照合する", async (t) => {
  t.mock.method(globalThis, "fetch", () => status(row.id));
  await assert.rejects(fetchStatus(calls, row.id));
  await assert.rejects(fetchStatus(shop, "11"));
  assert.equal((await fetchStatus(shop, row.id)).id, row.id);
});

test("FxTwitter v2の返信込みタイムラインから本人の新しい原投稿だけを取得", async (t) => {
  const tweet = {
    type: "status",
    author: { id: "1179402664754368512", screen_name: shop },
    text: "準備します",
    created_timestamp: 1735653600,
  };
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(
      url,
      "https://api.fxtwitter.com/2/profile/id:1179402664754368512/statuses?count=10&with_replies=1",
    );
    return Response.json({
      code: 200,
      results: [
        { ...tweet, id: "1" },
        { ...tweet, id: "2", replying_to: { screen_name: "someone" } },
        { ...tweet, id: "3", reposted_by: { id: "10" } },
        { ...tweet, id: "4", author: { screen_name: "other", id: "2" } },
        { ...tweet, id: "5", text: "@someone お返事" },
        { ...tweet, id: "6", replying_to_status: "120" },
        { ...tweet, id: "7" },
        { ...tweet, id: "7" },
        { ...tweet, id: "8", created_timestamp: 1735653601 },
      ],
    });
  });
  const p = await fetchPosts(shop, { SOURCE_MODE: "fx" }, new Set(["1"]));
  assert.equal(p.failedCount, 0);
  assert.deepEqual(
    p.map((r) => r.id),
    ["8", "7"],
  );
});
test("空のタイムライン、投稿者IDの不一致、429は成功にしない", async (t) => {
  let res;
  t.mock.method(globalThis, "fetch", () => res);
  const fx = () => fetchPosts(shop, { SOURCE_MODE: "fx" });
  res = Response.json({ code: 200, results: [] });
  await assert.rejects(fx);
  res = Response.json({
    code: 200,
    results: [
      {
        type: "status",
        author: { id: "99", screen_name: shop },
        id: "8",
        text: "本日休業",
        created_timestamp: 1735653601,
      },
    ],
  });
  await assert.rejects(fx);
  const start = Date.now();
  res = new Response("", { status: 429, headers: { "Retry-After": "180" } });
  await assert.rejects(
    fx,
    (err) => err.status === 429 && err.retryAt >= start + 180000,
  );
});
test("teapawtの写真リンクや第三者投稿を混ぜず投稿IDを降順で照合", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", (url) => {
    if (url === "https://teapawt.net/" + shop)
      return new Response(
        link("88") +
          [1, 10, 2, 9, 7]
            .map(
              (id) =>
                '<a class="tweet-link" href="/' +
                shop +
                "/status/" +
                id +
                '#m">',
            )
            .join(""),
      );
    const id = url.split("/").at(-1);
    seen.push(id);
    return status(id);
  });
  const posts = await fetchPosts(
    shop,
    { SOURCE_MODE: "teapawt" },
    new Set(["9"]),
  );
  assert.deepEqual(seen, ["10", "7", "2"]);
  assert.equal(posts.length, 3);
});

test("WorkersでもFxTwitterのタイムラインと個別投稿にアプリ識別子を送る", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(
      headers.get("user-agent"),
      "Rokutosei/1.0 (+https://github.com/tomo-x7/6tousei)",
    );
    assert.equal(headers.has("authorization"), false);
    seen.push(new URL(url).pathname);
    if (url.includes("/2/profile/")) return new Response(null, { status: 401 });
    return status(row.id);
  });
  await assert.rejects(fetchPosts(shop, { SOURCE_MODE: "fx" }), {
    status: 401,
  });
  await fetchStatus(shop, row.id);
  assert.deepEqual(seen, [
    "/2/profile/id:1179402664754368512/statuses",
    "/" + shop + "/status/" + row.id,
  ]);
});

test("店舗本人の原投稿に添付された先頭の写真だけを小サイズで収録", async (t) => {
  const photo = "https://pbs.twimg.com/media/For_test.jpg:large";
  const expected = "https://pbs.twimg.com/media/For_test?format=jpg&name=small";
  let tweet = {
    id: row.id,
    author: { id: "1179402664754368512", screen_name: shop },
    text: row.text,
    created_timestamp: Date.parse(row.createdAt) / 1000,
    media: {
      photos: [
        { url: photo },
        { url: "https://pbs.twimg.com/media/second_photo.png" },
      ],
    },
  };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ code: 200, tweet }),
  );
  assert.equal((await fetchStatus(shop, row.id)).photoUrl, expected);
  tweet = { ...tweet, replying_to_status: "1" };
  assert.equal((await fetchStatus(shop, row.id)).photoUrl, undefined);
  tweet = {
    ...tweet,
    replying_to_status: null,
    author: { id: "1607251265964376065", screen_name: calls },
  };
  assert.equal((await fetchStatus(calls, row.id)).photoUrl, undefined);
});

test("同じCDNの画像だけを正規化し、動画や偽装URLでも本文を残す", async (t) => {
  const photos = [
    "https://pbs.twimg.com/media/example?name=orig&format=png",
    "http://pbs.twimg.com/media/example.jpg",
    "https://pbs.twimg.com.evil.example/media/example.jpg",
    "https://pbs.twimg.com@evil.example/media/example.jpg",
    "https://evil.example@pbs.twimg.com/media/example.jpg",
    "https://pbs.twimg.com:443/media/example.jpg",
    "https://pbs.twimg.com/media/../media/example.jpg",
    "https://pbs.twimg.com/media/example.gif",
    "https://pbs.twimg.com/media/example?format=jpg&format=png",
    "https://pbs.twimg.com/media/example?format=jpg&url=evil",
    "https://pbs.twimg.com/media/example.jpg#fragment",
  ];
  for (const invalid of photos.slice(1))
    assert.equal(normalizePhotoUrl(invalid), null);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      photos.map((photoUrl, i) => ({ ...row, id: String(i + 1), photoUrl })),
    ),
  );
  const posts = await fetchPosts(shop, feed, new Set(["11"]));
  assert.equal(posts.length, 10);
  assert.equal(posts.failedCount, 0);
  assert.equal(
    posts[0].photoUrl,
    "https://pbs.twimg.com/media/example?format=png&name=small",
  );
  assert.ok(posts.slice(1).every((p) => !Object.hasOwn(p, "photoUrl")));
});
