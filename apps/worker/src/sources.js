// Keep provider-specific details out of the forecast and storage layers.
const authors = new Map([
  ["menya6tousei", "1179402664754368512"],
  ["oyobidashi6star", "1607251265964376065"],
]);
const validId = (id) => typeof id === "string" && /^[1-9]\d{0,19}$/.test(id);
const limit = 10;

// Only supported raster photos from X's media CDN. Rewrite the URL rather than
// passing through provider query parameters or downloading the original.
export function normalizePhotoUrl(value) {
  if (typeof value !== "string" || value.length > 300) return null;
  const match = value.match(
    /^https:\/\/pbs\.twimg\.com\/media\/([A-Za-z0-9_-]{1,120})(?:\.(jpe?g|png|webp)(?::(?:thumb|small|medium|large|orig))?)?(?:\?([A-Za-z0-9=&]+))?$/,
  );
  if (!match || match[0] !== value) return null;
  const [, id, extension, query] = match;
  const params = new URLSearchParams(query);
  const keys = [...params.keys()];
  if (
    new Set(keys).size !== keys.length ||
    keys.some((key) => key !== "format" && key !== "name")
  )
    return null;
  const requested = params.get("format");
  if (requested && extension && requested !== extension) return null;
  const format = requested ?? extension;
  if (!format || !/^(?:jpe?g|png|webp)$/.test(format)) return null;
  return `https://pbs.twimg.com/media/${id}?format=${format === "jpeg" ? "jpg" : format}&name=small`;
}

async function read(url, format, token) {
  // Redirects are never required, and the private feed token must stay on its origin.
  const headers = token ? { Authorization: "Bearer " + token } : {};
  // Workers may omit User-Agent by default. FxTwitter requires client identification.
  if (new URL(url).origin === "https://api.fxtwitter.com")
    headers["User-Agent"] =
      "Rokutosei/1.0 (+https://github.com/tomo-x7/6tousei)";
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers,
  });
  if (!response.ok) {
    await response.body?.cancel();
    const after = response.headers.get("Retry-After");
    const retryAt =
      after &&
      (/^\d+$/.test(after)
        ? Date.now() + 1000 * Number(after)
        : Date.parse(after));
    throw Object.assign(new Error("取得先 HTTP " + response.status), {
      status: response.status,
      retryAt: Number.isFinite(retryAt) ? retryAt : 0,
    });
  }
  return response[format]();
}

export function normalize(account, { id, createdAt, text, photoUrl }) {
  const time = Date.parse(createdAt);
  if (
    !validId(id) ||
    typeof text !== "string" ||
    text.length > 30000 ||
    typeof createdAt !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
      createdAt,
    ) ||
    !Number.isFinite(time) ||
    time > Date.now() + 60000
  ) {
    throw new Error("投稿の形式が不正です");
  }
  const photo = account === "menya6tousei" ? normalizePhotoUrl(photoUrl) : null;
  return {
    account,
    id,
    createdAt: new Date(time).toISOString(),
    text,
    ...(photo ? { photoUrl: photo } : {}),
  };
}

async function single(account, id, excludeReplies = false) {
  if (!authors.has(account) || !validId(id))
    throw new Error("投稿指定が不正です");
  const result = await read(
    `https://api.fxtwitter.com/${account}/status/${id}`,
    "json",
  );
  const tweet = result?.tweet;
  if (
    result?.code !== 200 ||
    tweet?.id !== id ||
    tweet.author?.id !== authors.get(account) ||
    tweet.author.screen_name?.toLowerCase() !== account ||
    !Number.isSafeInteger(tweet.created_timestamp)
  ) {
    throw new Error("投稿者・投稿ID・投稿時刻を確認できません");
  }
  if (excludeReplies && isReplyOrRepost(tweet)) return null;
  return fromTweet(account, tweet);
}

export function fetchStatus(account, id) {
  return single(account, id);
}

function isReplyOrRepost(tweet) {
  return (
    tweet.replying_to != null ||
    tweet.replying_to_status != null ||
    tweet.reposted_by != null ||
    /^\s*(?:@|RT\s+@)/i.test(tweet.text)
  );
}
function fromTweet(account, tweet) {
  if (
    tweet.author?.id !== authors.get(account) ||
    tweet.author.screen_name?.toLowerCase() !== account ||
    !Number.isSafeInteger(tweet.created_timestamp)
  )
    throw Error("投稿者または日時の不一致");
  const photo =
    account === "menya6tousei" &&
    !isReplyOrRepost(tweet) &&
    Array.isArray(tweet.media?.photos)
      ? tweet.media.photos[0]
      : null;
  return normalize(account, {
    id: tweet.id,
    text: tweet.text,
    createdAt: new Date(tweet.created_timestamp * 1000).toISOString(),
    photoUrl: photo?.url,
  });
}

async function fxTimeline(account, knownIds) {
  const result = await read(
    "https://api.fxtwitter.com/2/profile/id:" +
      authors.get(account) +
      "/statuses?count=10&with_replies=1",
    "json",
  );
  if (
    result?.code !== 200 ||
    !Array.isArray(result.results) ||
    !result.results.length
  )
    throw Error("タイムラインが空または不正です");
  const posts = [],
    seen = new Set(knownIds);
  let failed = 0;
  for (const row of result.results) {
    if (row?.type !== "status") {
      failed++;
      continue;
    }
    // A timeline may also contain the other participant's original post.
    if (
      isReplyOrRepost(row) ||
      (row.author?.screen_name &&
        row.author.screen_name.toLowerCase() !== account)
    )
      continue;
    try {
      const p = fromTweet(account, row);
      if (!seen.has(p.id)) posts.push(p);
      seen.add(p.id);
    } catch {
      failed++;
    }
  }
  posts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return finish(posts.slice(0, limit), failed);
}

async function teapawt(account, knownIds) {
  const html = await read("https://teapawt.net/" + account, "text");
  const ids = new Set();
  for (const [, handle, id] of html.matchAll(
    /<a class="tweet-link" href="\/([a-z0-9_]+)\/status\/([1-9]\d{0,19})(?:#m)?"/gi,
  )) {
    if (handle.toLowerCase() === account) ids.add(id);
  }
  if (!ids.size) throw Error("プロフィールの投稿が見つかりません");
  const newest = [...ids]
    .sort((a, b) => b.length - a.length || b.localeCompare(a))
    .slice(0, limit);
  const posts = [];
  let failed = 0;
  for (const id of newest.filter((id) => !knownIds.has(id)).slice(0, 3)) {
    try {
      const post = await single(account, id, true);
      if (post) posts.push(post);
    } catch (err) {
      if (err.status === 429 || err.retryAt) throw err;
      failed++;
    }
  }
  return finish(posts, failed);
}

async function mirror(account, knownIds) {
  const html = await read("https://twstalker.com/" + account, "text");
  const ids = new Set();
  for (const [, handle, id] of html.matchAll(
    /href=["']\/([a-z0-9_]+)\/status\/([1-9]\d{0,19})["']/gi,
  )) {
    if (handle.toLowerCase() === account) ids.add(id);
  }
  if (!ids.size) throw new Error("ミラーから投稿IDを検出できません");
  const pending = [...ids].filter((id) => !knownIds.has(id)).slice(0, limit);
  const posts = [];
  // Two accounts can run in parallel. Avoid exhausting six outbound connections.
  for (let i = 0; i < pending.length; i += 2) {
    const batch = await Promise.allSettled(
      pending.slice(i, i + 2).map((id) => fetchStatus(account, id)),
    );
    for (const result of batch)
      if (result.status === "fulfilled") posts.push(result.value);
  }
  return finish(posts, pending.length - posts.length);
}

async function jsonFeed(account, env, knownIds) {
  if (!env.FEED_URL?.includes("{account}"))
    throw new Error("FEED_URL を確認してください");
  const url = new URL(env.FEED_URL.replaceAll("{account}", account));
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("HTTPS が必要です");
  const rows = await read(url.href, "json", env.FEED_TOKEN);
  if (!Array.isArray(rows) || rows.length > 80)
    throw new Error("フィードの形式が不正です");
  const posts = [];
  const seen = new Set(knownIds);
  let failed = 0;
  for (const row of rows) {
    if (row?.account !== account) {
      failed++;
      continue;
    }
    if (seen.has(row.id)) continue;
    try {
      posts.push(normalize(account, row));
      seen.add(row.id);
    } catch {
      failed++;
    }
  }
  posts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return finish(posts.slice(0, limit), failed);
}

function finish(posts, failedCount) {
  if (failedCount && !posts.length)
    throw new Error("投稿の取得に失敗しました (" + failedCount + "件)");
  return Object.defineProperty(posts, "failedCount", { value: failedCount });
}

export async function fetchPosts(account, env, knownIds = new Set()) {
  if (!authors.has(account)) throw new Error("対象外のアカウントです");
  if (env.SOURCE_MODE === "fx") return fxTimeline(account, knownIds);
  if (env.SOURCE_MODE === "teapawt") return teapawt(account, knownIds);
  if (env.SOURCE_MODE === "json") return jsonFeed(account, env, knownIds);
  if (env.SOURCE_MODE === "mirror") return mirror(account, knownIds);
  throw new Error("SOURCE_MODE を確認してください");
}
