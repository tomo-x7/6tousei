import { tuning as t } from './tuning.js'

const DAY = 86400000
const JST = 9 * 3600000
const boundary = t.rolloverHour * 60
const iso = (day) => new Date(day * DAY).toISOString().slice(0, 10)
const dayAt = (ms) => Math.floor((ms + JST - boundary * 60000) / DAY)

function dateFor(text, ms) {
  const calendar = Math.floor((ms + JST) / DAY)
  const match = text.match(/(?:^|[^\d])([01]?\d)(?:\/|月)([0-3]?\d)(?!\d)/)
  if (match) {
    // 年末年始には投稿日に最も近い同月日を使用。
    const year = new Date(ms + JST).getUTCFullYear()
    const candidates = [year - 1, year, year + 1]
      .map((y) => new Date(Date.UTC(y, match[1] - 1, +match[2])))
      .filter(
        (d) =>
          d.getUTCMonth() === +match[1] - 1 && d.getUTCDate() === +match[2],
      )
      .map((d) => d.getTime() / DAY)
    return candidates.sort(
      (a, b) => Math.abs(calendar - a) - Math.abs(calendar - b),
    )[0]
  }
  if (/明後日/.test(text)) return calendar + 2
  if (/明日|あした/.test(text)) return calendar + 1
  return dayAt(ms)
}

const time =
  '([0-9]{1,2})(?::([0-5][0-9])|時(?:([0-5]?[0-9])分|半)?)(?:くらい|頃|ごろ)?'
const hours = new RegExp(
  '(?:^|[^0-9])' +
    time +
    '\\s*(?:[〜~-]|から|より|開店|オープン|営業開始)\\s*(?:' +
    time +
    ')?',
)
const bookingTime = new RegExp(
  time + '\\s*(?:から|より|[〜~])?\\s*(?:記帳|きちょう)',
)
const bookingAfter = new RegExp('(?:記帳開始|きちょうかいし)[: は]*' + time)
function minuteOf(match, offset) {
  const h = +match[offset]
  if (!(h < 36)) return null
  return (
    h * 60 +
    Number(
      match[offset + 1] ??
        match[offset + 2] ??
        (match[0].includes(h + '時半') ? 30 : 0),
    )
  )
}

function extractMenu(text) {
  return text
    .split(/\n|[。!]/)
    .map((line) =>
      line
        .replace(hours, ' ')
        .replace(/\d+月\d+日|\d+\/\d+|メニュー[: ]*|準備中|本日は/g, '')
        .trim(),
    )
    .filter(
      (line) =>
        /らーめん|ラーメン|そば|蕎麦|つけ麺|つけめん|まぜ麺|まぜめん|こってり|油麺|タンメン|ブラック|ブルドック/.test(
          line,
        ) && !/完売|終了|お休み|なし|休止|予定なし|中止|中断|残り/.test(line),
    )
    .join('・')
    .slice(0, 90)
}

function empty() {
  return {
    status: 'unknown',
    start: null,
    signup: null,
    end: null,
    signupStatus: 'unknown',
    menu: '',
    calls: [],
    links: [],
  }
}

function observations(posts, now) {
  const days = new Map()
  const seen = new Set()
  const sorted = posts
    .map((p) => ({ ...p, ms: Date.parse(p.createdAt) }))
    .filter((p) => p.ms <= now && dayAt(p.ms) >= dayAt(now) - t.historyDays)
    .sort((a, b) => a.ms - b.ms)
  for (const { account, id, text: body, ms } of sorted) {
    const shop = account === 'menya6tousei'
    if ((!shop && account !== 'oyobidashi6star') || seen.has(id) || !body)
      continue
    seen.add(id)
    const text = body.normalize('NFKC').trim()
    if (/^(?:@|RT |昨日)|催事|出店|通販|宅麺/.test(text)) continue
    const day = dateFor(text, ms)
    if (day == null) continue
    const minute = Math.floor((ms + JST - day * DAY) / 60000)
    const booking = text.match(bookingTime) ?? text.match(bookingAfter)
    const times =
      shop && (booking ? text.replace(booking[0], ' ') : text).match(hours)
    let start = times ? minuteOf(times, 1) : null
    if (start !== null && start < boundary && day === dayAt(ms)) start += 1440
    const stop =
      shop &&
      /(?:本日|明日|今日|^)(?:は)?休み|お休み|休業|臨時休|店休|営業(?:は)?(?:しません|中止|なし)/.test(
        text,
      ) &&
      !/休み(?:ません|なし)|休業なし/.test(text)
    const ended =
      shop &&
      /^(?:本日(?:の営業)?(?:は)?|営業)?(?:おしまい|終了|閉店|完売|売り切れ)/.test(
        text,
      )
    const signupStatus = /記帳解除|記帳なし|記帳不要/.test(text)
      ? 'free'
      : /記帳(?:は|を)?(?:おしまい|終了|締め?切(?:り?ました|り?です|ります|$))/.test(
            text,
          )
        ? 'closed'
        : /記帳(?:を)?開始|きちょうかいし|記帳始め|記帳済|記帳中/.test(text) ||
            booking
          ? 'started'
          : null
    const call =
      !shop &&
      text.match(
        /(?:^|[^a-z])([a-z])(?:の)?(?:方|かた|ブロック)(?:も|は)?(?:どうぞ|お並び|お越し)/i,
      )
    const menu = shop ? extractMenu(text) : ''
    const planned =
      shop && /営業します|営業予定|夜からです|お並び可能/.test(text)
    const preparing = shop && /準備中|準備します|じゅんびちゅう/.test(text)
    if (!(
      stop ||
      ended ||
      planned ||
      preparing ||
      signupStatus ||
      call ||
      menu ||
      start !== null
    ))
      continue
    const prev = days.get(day)
    const newSession =
      prev &&
      (prev.status === 'ended' ||
        (prev.end != null &&
          (start ?? (signupStatus === 'started' ? minute : -1)) >= prev.end))
    const d =
      !prev ||
      newSession ||
      stop ||
      (prev.status === 'closed' && (planned || start !== null || signupStatus))
        ? empty()
        : prev
    days.set(day, d)
    // 呼出が続いても直近の開店告知をリンクから落とさない。
    const link = `https://x.com/${account}/status/${id}`
    if (start !== null) d.schedule = link
    d.links = [link, ...d.links.filter((url) => url !== d.schedule)].slice(0, 3)
    if (d.schedule && d.schedule !== link) d.links.push(d.schedule)
    if (stop || ended) {
      d.status = stop ? 'closed' : 'ended'
      if (ended && minute >= 0) d.end = minute
      continue
    }
    if (start !== null || signupStatus || planned || call) d.status = 'open'
    if (start !== null) {
      d.start = start
      const end = minuteOf(times, 4)
      if (end !== null) d.end = end < start ? end + 1440 : end
    }
    if (menu) d.menu = menu
    if (preparing) d.preparing = true
    if (signupStatus) {
      d.signupStatus = signupStatus
      if (booking) {
        d.signup = minuteOf(booking, 1)
        if (d.signup !== null && d.signup < boundary && day === dayAt(ms))
          d.signup += 1440
      } else if (
        signupStatus === 'started' &&
        !/済|記帳中/.test(text) &&
        minute >= 0
      )
        d.signup ??= minute
    }
    if (call && minute >= 0)
      d.calls.push({ block: call[1].toUpperCase(), minute })
  }
  return days
}

function median(values) {
  const v = [...values].sort((a, b) => a - b)
  return (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2
}
function rounded(value) {
  return Math.round(value / t.roundMinutes) * t.roundMinutes
}
function popularMenu(pool) {
  const counts = new Map()
  for (const d of pool) {
    const name = d.menu.split('・')[0]
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const [menu, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? []
  return menu ? `候補：${menu}（過去${count}回）` : ''
}

export function forecast(posts, now = new Date()) {
  const today = dayAt(+now)
  const minute = Math.floor((+now + JST - today * DAY) / 60000)
  const days = observations(posts, +now)
  const history = [...days]
    .filter(
      ([key, d]) =>
        key < today && key >= today - t.historyDays && d.status !== 'unknown',
    )
    .sort(([a], [b]) => b - a)
  return Array.from({ length: 7 }, (_, i) => {
    const day = today + i
    let d = days.get(day) ?? empty()
    const elapsed = !i && d.end !== null && minute >= d.end
    const evening = t.eveningHour * 60
    const afterMorning =
      (d.status === 'ended' || elapsed) &&
      d.start !== null &&
      d.start < evening &&
      history.some(([, v]) => v.start >= evening)
    if (afterMorning) d = { ...empty(), links: d.links }

    const { preparing, schedule, ...result } = d
    result.date = iso(day)
    result.estimatedStart = result.estimatedSignup = false
    if (elapsed && !afterMorning) result.status = 'ended'
    if (result.status === 'closed' || result.status === 'ended') {
      result.score = result.status === 'closed' ? 0 : 100
      result.reason =
        result.status === 'closed'
          ? '店舗の休業告知'
          : (d.status === 'ended' ? '終了告知' : '告知の終了時刻を経過') +
            (d.start !== null && d.start < t.eveningHour * 60
              ? '。夜の部は未告知'
              : '')
      return result
    }
    const relevant = afterMorning
      ? history.filter(([, v]) => v.start >= evening || v.status === 'closed')
      : history
    const weekday = relevant.filter(([key]) => (day - key) % 7 === 0)
    const same = weekday.length >= t.weekdaySamples
    const pool = (same ? weekday : relevant).map(([, v]) => v)
    const open = pool.filter((v) => v.status !== 'closed')
    const known = d.status === 'open'
    result.score = known
      ? 100
      : pool.length
        ? Math.round(
            (100 * (open.length + t.priorPerOutcome)) /
              (pool.length + 2 * t.priorPerOutcome),
          )
        : null
    result.outlook =
      result.score == null
        ? '告知待ち'
        : result.score >= t.likelyScore
          ? '営業しそう'
          : result.score < t.unlikelyBelow
            ? '休業寄り'
            : 'まだ不明'
    const reasons = afterMorning
      ? ['朝・昼営業は終了。夜は未告知']
      : known
        ? ['公式告知あり']
        : preparing
          ? ['準備の投稿あり']
          : ['営業未告知']
    if (pool.length)
      reasons.push(
        `${same ? '同曜日' : '全曜日'}の観測${pool.length}日中${open.length}日営業`,
      )
    else if (!known) reasons.push('履歴不足')
    const starts = open.filter((v) => v.start !== null)
    const night = starts.filter((v) => v.start >= t.eveningHour * 60)
    const preferNight =
      d.start !== null
        ? d.start >= evening
        : d.signup >= evening || night.length >= starts.length / 2
    const sample = preferNight ? night : starts.filter((v) => v.start < evening)
    if (d.start === null && !sample.length && d.signup !== null) {
      result.estimatedStart = true
      result.start = rounded(d.signup + t.signupLead)
      reasons.push('記帳から開店を推定')
    }
    if (d.start === null && sample.length) {
      result.estimatedStart = true
      result.start = rounded(median(sample.map((v) => v.start)))
      if (d.signup !== null && d.signup > result.start) {
        result.start = rounded(d.signup + t.signupLead)
        reasons.push('記帳から開店を推定')
      } else reasons.push(`開店は${sample.length}回の中央値`)
    }
    if (
      d.signup === null &&
      d.signupStatus === 'unknown' &&
      result.start !== null
    ) {
      const leads = sample
        .filter((v) => v.signup !== null && v.start >= v.signup)
        .map((v) => v.start - v.signup)
      const lead = leads.length ? rounded(median(leads)) : t.signupLead
      result.estimatedSignup = true
      result.signup = Math.max(0, result.start - lead)
      reasons.push(`記帳は開店${lead}分前と推定`)
    }
    if (
      d.start === null &&
      result.start !== null &&
      !i &&
      result.start < minute
    )
      reasons.push('推定時刻を経過')
    if (!d.menu) result.menu = popularMenu(starts.length ? sample : open)
    result.reason = reasons.join('。')
    return result
  })
}
