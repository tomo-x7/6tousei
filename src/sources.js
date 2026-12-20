// Keep provider-specific details out of the forecast and storage layers.
const authors = new Map([
  ['menya6tousei', '1179402664754368512'],
  ['oyobidashi6star', '1607251265964376065'],
])
const validId = id => typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id)
const limit = 10

async function read(url, format, token) {
  // Redirects are never required, and the private feed token must stay on its origin.
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('取得先 HTTP ' + response.status)
  }
  return response[format]()
}

export function normalize(account, { id, createdAt, text }) {
  const time = Date.parse(createdAt)
  if (!validId(id) || typeof text !== 'string' || text.length > 30000 ||
      typeof createdAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(createdAt) ||
      !Number.isFinite(time) || time > Date.now() + 60000) {
    throw new Error('投稿の形式が不正です')
  }
  return { account, id, createdAt: new Date(time).toISOString(), text }
}

export async function fetchStatus(account, id) {
  if (!authors.has(account) || !validId(id)) throw new Error('投稿指定が不正です')
  const result = await read(`https://api.fxtwitter.com/${account}/status/${id}`, 'json')
  const tweet = result?.tweet
  if (result?.code !== 200 || tweet?.id !== id || tweet.author?.id !== authors.get(account) ||
      tweet.author.screen_name?.toLowerCase() !== account ||
      !Number.isSafeInteger(tweet.created_timestamp)) {
    throw new Error('投稿者・投稿ID・投稿時刻を確認できません')
  }
  return normalize(account, { id, createdAt: new Date(tweet.created_timestamp * 1000).toISOString(), text: tweet.text })
}

async function mirror(account, knownIds) {
  const html = await read('https://twstalker.com/' + account, 'text')
  const ids = new Set()
  for (const [, handle, id] of html.matchAll(/href=["']\/([a-z0-9_]+)\/status\/([1-9]\d{0,19})["']/gi)) {
    if (handle.toLowerCase() === account) ids.add(id)
  }
  if (!ids.size) throw new Error('ミラーから投稿IDを検出できません')
  const pending = [...ids].filter(id => !knownIds.has(id)).slice(0, limit)
  const posts = []
  // Two accounts can run in parallel. Avoid exhausting six outbound connections.
  for (let i = 0; i < pending.length; i += 2) {
    const batch = await Promise.allSettled(pending.slice(i, i + 2).map(id => fetchStatus(account, id)))
    for (const result of batch) if (result.status === 'fulfilled') posts.push(result.value)
  }
  return finish(posts, pending.length - posts.length)
}

async function jsonFeed(account, env, knownIds) {
  if (!env.FEED_URL?.includes('{account}')) throw new Error('FEED_URL を確認してください')
  const url = new URL(env.FEED_URL.replaceAll('{account}', account))
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('HTTPS が必要です')
  const rows = await read(url.href, 'json', env.FEED_TOKEN)
  if (!Array.isArray(rows) || rows.length > 80) throw new Error('フィードの形式が不正です')
  const posts = []
  const seen = new Set(knownIds)
  let failed = 0
  for (const row of rows) {
    if (row?.account !== account) {
      failed++
      continue
    }
    if (seen.has(row.id)) continue
    try {
      posts.push(normalize(account, row))
      seen.add(row.id)
    } catch {
      failed++
    }
  }
  posts.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return finish(posts.slice(0, limit), failed)
}

function finish(posts, failedCount) {
  if (failedCount && !posts.length) throw new Error('投稿の取得に失敗しました (' + failedCount + '件)')
  return Object.defineProperty(posts, 'failedCount', { value: failedCount })
}

export async function fetchPosts(account, env, knownIds = new Set()) {
  if (!authors.has(account)) throw new Error('対象外のアカウントです')
  if (env.SOURCE_MODE === 'json') return jsonFeed(account, env, knownIds)
  if (env.SOURCE_MODE === 'mirror') return mirror(account, knownIds)
  throw new Error('SOURCE_MODE を確認してください')
}
