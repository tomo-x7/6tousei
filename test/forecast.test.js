import test from 'node:test'
import assert from 'node:assert/strict'
import { forecast } from '../src/forecast.js'

let id = 0
const at = (stamp) => new Date('2026-' + stamp + '+09:00')
const post = (stamp, text, call = false) => ({
  id: String(++id),
  account: call ? 'oyobidashi6star' : 'menya6tousei',
  createdAt: at(stamp).toISOString(),
  text,
})

test('日付またぎ、告知前の呼び出し、表記ゆれ、重複、未来の投稿', () => {
  const a = post('12-20T00:07', 'Ａの方どうぞ！', true)
  const posts = [
    post('12-19T23:36', '記帳開始しています。'),
    a,
    a,
    post('12-20T00:13', '12/19\n24:15〜28:00\n煮干しらーめん'),
    post('12-20T00:53', 'おまたせしました！Bのかたもどうぞ！', true),
    post('12-20T03:12', 'iの方もどうぞ！', true),
    post('12-20T03:20', '記帳おしまいです！', true),
    post('12-20T03:50', '記帳解除！', true),
    post('12-20T07:22', '12/20 7:30くらい〜9:30くらい\nふとめんの中華そば'),
    post('12-20T09:24', 'おしまい！'),
  ].reverse()
  const [d, next] = forecast(posts, at('12-20T03:30'))
  assert.equal(d.date, '2026-12-19')
  assert.equal(d.start, 1455)
  assert.equal(d.end, 1680)
  assert.equal(d.signup, 1416)
  assert.equal(d.menu, '煮干しらーめん')
  assert.equal(d.signupStatus, 'closed')
  assert.equal(d.status, 'open')
  assert.deepEqual(d.calls, [
    { block: 'A', minute: 1447 },
    { block: 'B', minute: 1493 },
    { block: 'I', minute: 1632 },
  ])
  assert.equal(next.start, null)
  assert.equal(forecast(posts, at('12-20T03:51'))[0].signupStatus, 'free')
  const [morning] = forecast(posts, at('12-20T09:00'))
  assert.equal(morning.start, 450)
  assert.equal(morning.end, 570)
  assert.deepEqual(morning.calls, [])
  assert.equal(forecast(posts, at('12-20T10:00'))[0].status, 'unknown')
})

test('変更と終了を反映し、同じ日の夜営業に朝の記帳を引き継がない', () => {
  const posts = [
    post('12-16T07:10', 'きちょうかいしです'),
    post('12-16T07:30', '7:40〜10:00 中華そば'),
    post('12-16T21:08', 'Ｆまで記帳済みです'),
    post('12-16T21:18', '21:40〜25:00ラストオーダー'),
    post('12-16T21:41', '22:00からに変更します'),
  ]
  assert.equal(forecast(posts, at('12-16T08:00'))[0].signup, 430)
  assert.equal(forecast(posts, at('12-16T11:00'))[0].status, 'ended')
  const [d] = forecast(posts, at('12-16T22:00'))
  assert.equal(d.start, 1320)
  assert.equal(d.end, 1500)
  assert.equal(d.signup, null)
  assert.equal(d.signupStatus, 'started')
  assert.equal(d.menu, '')
  assert.deepEqual(d.calls, [])
})

test('年末年始の予定、休業、記帳と開店時刻の区別', () => {
  const result = forecast(
    [
      post('12-31T10:00', '明日はお休みです'),
      post('12-31T10:03', '1/2 18:30から記帳開始 19時半〜1時'),
    ],
    at('12-31T20:00'),
  )
  assert.equal(result.length, 7)
  assert.equal(result[1].date, '2027-01-01')
  assert.equal(result[1].score, 0)
  assert.equal(result[2].date, '2027-01-02')
  assert.equal(result[2].signup, 1110)
  assert.equal(result[2].start, 1170)
  assert.equal(result[2].end, 1500)
})

test('未観測、返信・通販・別アカウントを休業や営業に数えない', () => {
  const posts = [
    post('12-19T18:00', '@friend 今日はお休みです'),
    post('12-19T19:00', '通販営業します'),
    { ...post('12-19T20:00', '営業します'), account: 'other' },
  ]
  const days = forecast(posts, at('12-20T06:00'))
  assert.ok(
    days.every(
      (d) => d.score === null && d.status === 'unknown' && d.start === null,
    ),
  )
})

test('同曜日の観測が少なければ全体、蓄積後は同曜日から推定', () => {
  const posts = [
    post('12-12T18:00', '20:00〜23:30 醤油らーめん'),
    post('12-09T18:00', '本日休業'),
  ]
  const now = at('12-19T12:00')
  const [few] = forecast(posts, now)
  assert.equal(few.score, 50)
  assert.equal(few.signup, 1160)
  assert.match(few.reason, /全曜日/)
  posts.push(
    post('12-05T19:00', '記帳開始'),
    post('12-05T19:20', '19:30〜23:30 醤油らーめん'),
    post('11-28T20:00', '21:00〜23:30 みそらーめん'),
  )
  const [many] = forecast(posts, now)
  assert.match(many.reason, /同曜日/)
  assert.equal(many.score, 71)
  assert.equal(many.start, 1200)
  assert.equal(many.signup, 1170)
  assert.match(many.menu, /候補.*醤油らーめん/)
})

test('朝の終了後は夜の候補を試算し、実際の告知で更新', () => {
  const posts = [
    post('12-19T19:00', '20:00〜25:00 こってり'),
    post('12-20T07:15', '7:30〜9:30 中華そば'),
    post('12-20T08:12', '記帳解除！', true),
    post('12-20T09:24', 'おしまい！'),
    post('12-20T19:00', '記帳開始'),
    post('12-20T19:12', '19:30〜23:00 つけめん'),
  ]
  const [night] = forecast(posts, at('12-20T11:00'))
  assert.match(night.reason, /朝.*終了/)
  assert.equal(night.status, 'unknown')
  assert.equal(night.signupStatus, 'unknown')
  assert.equal(night.start, 1200)
  assert.equal(night.estimatedStart, true)
  assert.equal(night.estimatedSignup, true)
  assert.match(night.menu, /こってり/)
  const [confirmed] = forecast(posts, at('12-20T20:00'))
  assert.equal(confirmed.start, 1170)
  assert.equal(confirmed.estimatedStart, false)
  assert.equal(confirmed.estimatedSignup, false)
  assert.equal(confirmed.menu, 'つけめん')
})

test('履歴なしでも記帳開始後の開店を試算', () => {
  const [d] = forecast([post('12-19T23:35', '記帳開始')], at('12-19T23:36'))
  assert.equal(d.start, 1455)
  assert.equal(d.estimatedStart, true)
})
