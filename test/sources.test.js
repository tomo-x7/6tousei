import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchPosts, fetchStatus } from '../src/sources.js'

const shop = 'menya6tousei'
const calls = 'oyobidashi6star'
const mirror = { SOURCE_MODE: 'mirror' }
const feed = { SOURCE_MODE: 'json', FEED_URL: 'https://example.org/{account}.json', FEED_TOKEN: 'secret' }
const row = { account: shop, id: '9007199254740993', createdAt: '2025-01-02T00:15:00+09:00', text: '記帳始めます' }
const link = id => `<a href="/${shop}/status/${id}">post</a>`
function status(id, authorId = '1179402664754368512') {
  return Response.json({ code: 200, tweet: {
    id, author: { screen_name: shop, id: authorId }, text: row.text,
    created_timestamp: Date.parse(row.createdAt) / 1000,
  } })
}

test('定義外のアカウントや不正なURLへは通信しない', async t => {
  const mock = t.mock.method(globalThis, 'fetch', () => {})
  await assert.rejects(fetchPosts('other', mirror))
  await assert.rejects(fetchStatus(shop, '2?q'))
  await assert.rejects(fetchPosts(shop, { ...feed, FEED_URL: 'http://example.org/{account}' }))
  await assert.rejects(fetchPosts(shop, { SOURCE_MODE: 'disabled' }))
  assert.equal(mock.mock.callCount(), 0)
})

test('JSONは許可した投稿のみを重複なくUTCに揃え、部分失敗を伝える', async t => {
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(url, 'https://example.org/menya6tousei.json')
    assert.equal(init.headers.Authorization, 'Bearer secret')
    assert.equal(init.redirect, 'error')
    return Response.json([row, row, { ...row, id: '99' }, { ...row, id: 2 },
      { ...row, id: '3', createdAt: '2025-01-01' }, { ...row, account: calls }])
  })
  const posts = await fetchPosts(shop, feed, new Set(['99']))
  assert.deepEqual(posts, [{ ...row, createdAt: '2025-01-01T15:15:00.000Z' }])
  assert.equal(posts.failedCount, 3)
})

test('ミラーで発見した未知の投稿を最大10件取得し、個別の障害では他の投稿を残す', async t => {
  const ids = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.Authorization, undefined)
    if (url === 'https://twstalker.com/' + shop) {
      return new Response(link(1) + link(2) + link(99).replace(shop, calls)
        + Array.from({length: 12}, (_, i) => link(i + 1)).join(''))
    }
    const id = url.split('/').at(-1)
    ids.push(id)
    if (id === '2') return new Response(null, { status: 503 })
    return status(id)
  })
  const posts = await fetchPosts(shop, { ...feed, ...mirror }, new Set(['1']))
  assert.deepEqual(ids, Array.from({length: 10}, (_, i) => String(i + 2)))
  assert.equal(posts.failedCount, 1)
  assert.equal(posts.length, 9)
  assert.equal(posts[0].text, row.text)
  assert.equal(posts[0].createdAt, '2025-01-01T15:15:00.000Z')
})

test('既知の投稿だけなら取得成功、HTML変更や全件失敗はエラー', async t => {
  let html = link(1)
  t.mock.method(globalThis, 'fetch', url =>
    url.startsWith('https://twstalker.com/') ? new Response(html) : status('1', '77'))
  assert.deepEqual(await fetchPosts(shop, mirror, new Set(['1'])), [])
  await assert.rejects(fetchPosts(shop, mirror))
  html = 'verification required'
  await assert.rejects(fetchPosts(shop, mirror))
})

test('単体取得は指定投稿と著者を照合する', async t => {
  t.mock.method(globalThis, 'fetch', () => status(row.id))
  await assert.rejects(fetchStatus(calls, row.id))
  await assert.rejects(fetchStatus(shop, '11'))
  assert.equal((await fetchStatus(shop, row.id)).id, row.id)
})
