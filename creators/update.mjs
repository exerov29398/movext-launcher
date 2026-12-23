// Finds YouTube videos that carry the server's hashtag and sorts them by channel: live now, past
// lives, clips and Shorts. Usage: node update.mjs <creators.json> <creators-ban.json>
//
// YouTube's free limits: 100 searches a day, and 10,000 points a day for everything else.
//  - new channels: 2 searches every 30 minutes (96 a day). YouTube's search leaves many out, so a
//    channel seen playing here, or listed in creators-add.json, has its own uploads checked too
//  - channels already known: their newest uploads on every run (1 point each)
//  - each channel's older uploads too, once a day (up to 500 videos), so a tag added later is found
//  - every kept video is looked at again every 6 hours (removed ones disappear)
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const TAG = 'triggeracademyrp'
const SHORT_TAG = 'triggeracademy' // others use it too (a shooting school, for one), so the video must also look like ours
const OURS = /[\u0E00-\u0E7F]|minecraft|movext/i
const SEARCH_EVERY = 29 * 60_000
const FULL_EVERY = 6 * 3600_000
const MAX_CHANNELS = 100
const PER_RUN = 40 // channels whose uploads are read in one run
const KEEP = 60 // videos kept of each kind, per channel
const WATCH_MAX = 150 // channels without a tagged video yet that are checked anyway
const WORDS = ['#triggeracademyrp', '#triggeracademy', 'Trigger Academy RP', 'Trigger Academy']
const SHORT_MAX = 180
const OLD_PAGES = 10 // pages of 50 older uploads read once a day
const OLD_EVERY = 24 * 3600_000

const API = process.env.YOUTUBE_API_BASE || 'https://www.googleapis.com/youtube/v3'
const KEY = process.env.YOUTUBE_API_KEY

const tagIn = (tag, text) => new RegExp(`[#＃]${tag}(?![\\p{L}\\p{M}\\p{N}_])`, 'iu').test(text)
export const hasTag = (s) => {
  const text = `${s?.title ?? ''}\n${s?.description ?? ''}`
  return tagIn(TAG, text) || (tagIn(SHORT_TAG, text) && OURS.test(text))
}

export const seconds = (iso) => {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso ?? '')
  return m ? +(m[1] ?? 0) * 86400 + +(m[2] ?? 0) * 3600 + +(m[3] ?? 0) * 60 + +(m[4] ?? 0) : 0
}

/** Accepts what people paste: an id, a handle, or any YouTube link. */
export const videoId = (s) => /(?:v=|youtu\.be\/|\/(?:shorts|live|embed)\/)([\w-]{11})/.exec(s)?.[1] ?? (/^[\w-]{11}$/.test(String(s).trim()) ? String(s).trim() : null)
export const channelKey = (s) => {
  const t = decodeURIComponent(String(s).trim())
  return /UC[\w-]{22}/.exec(t)?.[0] ?? ('@' + (/@([^/?#\s]+)/.exec(t)?.[1] ?? t)).toLowerCase()
}

/** What the launcher shows for one video, or null when it does not belong there. */
export function toVideo(v) {
  const s = v.snippet ?? {}, live = v.liveStreamingDetails, len = seconds(v.contentDetails?.duration)
  if (!hasTag(s)) return null
  if (v.status?.privacyStatus !== 'public' || s.liveBroadcastContent === 'upcoming') return null
  const adult = v.contentDetails?.contentRating?.ytRating === 'ytAgeRestricted' // YouTube checks the age, so it opens there
  const tall = Number(v.player?.embedHeight) > Number(v.player?.embedWidth)
  const kind =
    s.liveBroadcastContent === 'live' ? 'live'
    : live?.actualStartTime ? 'replay'
    : len > 0 && len <= SHORT_MAX && (tall || /#shorts?(?![\p{L}\p{N}_])/iu.test(`${s.title} ${s.description}`)) ? 'short'
    : 'clip'
  return {
    id: v.id,
    channel: s.channelId,
    title: s.title,
    kind,
    at: live?.actualStartTime ?? s.publishedAt,
    seconds: len,
    views: Number(v.statistics?.viewCount) || 0,
    ...(kind === 'live' && live?.concurrentViewers ? { viewers: Number(live.concurrentViewers) } : {}),
    embed: !adult && v.status?.embeddable !== false,
    ...(adult ? { adult } : {})
  }
}

async function ask(path, params) {
  const url = `${API}/${path}?${new URLSearchParams(params)}`
  for (let i = 0; ; i++) {
    const res = await fetch(url, { headers: { 'x-goog-api-key': KEY }, signal: AbortSignal.timeout(20_000) }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: { message: String(e.message) } }) }))
    if (res.ok) return res.json()
    const why = (await res.json().catch(() => ({}))).error?.message ?? ''
    if (i < 2 && (res.status === 0 || res.status >= 500)) {
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)))
      continue
    }
    throw new Error(`YouTube ${path} ${res.status}: ${why}`)
  }
}

const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n))
const load = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : fallback)

export async function update(old, ban, now = Date.now(), add = {}) {
  const banned = new Set((ban.channels ?? []).filter(Boolean).map(channelKey))
  const dropped = new Set((ban.videos ?? []).map(videoId).filter(Boolean))
  const isBanned = (c) => banned.has(c.id) || banned.has((c.handle ?? '').toLowerCase())
  const watched = new Map(Object.entries(old.watched ?? {})) // channel id -> when its uploads were last read
  const handles = { ...old.handles }
  const known = new Map((old.channels ?? []).map((c) => [c.id, c]))
  const kept = new Map()
  for (const c of known.values()) for (const v of c.videos) kept.set(v.id, { ...v, channel: c.id })
  const look = new Set() // videos to read again
  let searchedAt = old.searchedAt ?? 0, fullAt = old.fullAt ?? 0, step = old.step ?? 0

  for (const key of (add.channels ?? []).filter(Boolean).map(channelKey)) {
    if (key[0] === '@' && !handles[key])
      try {
        handles[key] = (await ask('channels', { part: 'id', forHandle: key })).items?.[0]?.id
      } catch (e) {
        console.log('handle skipped:', key, e.message)
      }
    const id = key[0] === '@' ? handles[key] : key
    if (id && !known.has(id) && !watched.has(id)) watched.set(id, 0)
  }

  if (now - searchedAt >= SEARCH_EVERY) {
    searchedAt = now // also after an error: a used-up day must not be asked again every run
    const common = { part: 'snippet', q: '#' + TAG, type: 'video', maxResults: '50', safeSearch: 'moderate' }
    // one search for the newest, one that takes turns: live now, then other words and older months
    const month = (n) => new Date(now - n * 30 * 86400_000).toISOString().replace(/\.\d+/, '')
    const i = step++ >> 1, back = Math.floor(i / WORDS.length) % 4
    const other = step % 2 ? { eventType: 'live' } : { q: WORDS[i % WORDS.length], order: 'date', publishedAfter: month(back + 1), publishedBefore: month(back) }
    for (const extra of [{ order: 'date' }, other])
      try {
        for (const x of (await ask('search', { ...common, ...extra })).items ?? []) {
          if (x.id?.videoId) look.add(x.id.videoId)
          const c = x.snippet?.channelId
          if (c && !known.has(c) && !watched.has(c) && watched.size < WATCH_MAX && /trigger\s*academy/i.test(x.snippet.title)) watched.set(c, 0)
        }
      } catch (e) {
        console.log('search skipped:', e.message)
      }
  }

  // the channels read longest ago go first, so every channel gets its turn
  const readAt = new Map([...watched, ...[...known.values()].map((c) => [c.id, c.readAt ?? 0])])
  const wholeAt = new Map(Object.entries(old.wholeAt ?? {}))
  const turn = [...known.values(), ...[...watched.keys()].filter((id) => !known.has(id)).map((id) => ({ id }))].filter((c) => !isBanned(c)).sort((a, b) => readAt.get(a.id) - readAt.get(b.id)).slice(0, PER_RUN)
  for (const group of chunks(turn, 8))
    await Promise.all(group.map(async (c) => {
      try {
        const first = now - (wholeAt.get(c.id) ?? 0) >= OLD_EVERY
        for (let page = '', n = 0; n < (first ? OLD_PAGES : 1); n++) {
          const r = await ask('playlistItems', { part: 'snippet', playlistId: 'UU' + c.id.slice(2), maxResults: first ? '50' : '15', ...(page ? { pageToken: page } : {}) })
          for (const x of r.items ?? []) {
            const id = x.snippet?.resourceId?.videoId
            if (id && !kept.has(id) && hasTag(x.snippet)) look.add(id)
          }
          if (!(page = r.nextPageToken)) break
        }
        readAt.set(c.id, now)
        if (first) wholeAt.set(c.id, now)
      } catch (e) {
        console.log('channel skipped:', c.id, e.message)
      }
    }))

  for (const v of kept.values()) if (v.kind === 'live') look.add(v.id)
  if (now - fullAt >= FULL_EVERY) {
    fullAt = now
    for (const id of kept.keys()) look.add(id)
  }

  const ids = [...look].filter((id) => !dropped.has(id))
  for (const group of chunks(ids, 50)) {
    const r = await ask('videos', { part: 'snippet,contentDetails,liveStreamingDetails,statistics,status,player', id: group.join(','), maxHeight: '720', maxWidth: '1280' })
    const got = new Map((r.items ?? []).map((v) => [v.id, toVideo(v)]))
    for (const id of group) got.get(id) ? kept.set(id, got.get(id)) : kept.delete(id)
  }
  for (const id of dropped) kept.delete(id)

  const by = new Map()
  for (const v of kept.values()) by.set(v.channel, [...(by.get(v.channel) ?? []), v])
  const latest = (list) => Math.max(...list.map((v) => Date.parse(v.at) || 0))
  const order = [...by].sort((a, b) => latest(b[1]) - latest(a[1]))

  const info = new Map()
  const need = order.map(([id]) => id).filter((id) => !known.has(id) || fullAt === now)
  for (const group of chunks(need, 50))
    for (const c of (await ask('channels', { part: 'snippet,statistics', id: group.join(','), maxResults: '50' })).items ?? [])
      info.set(c.id, {
        name: c.snippet.title,
        handle: c.snippet.customUrl ?? '',
        avatar: c.snippet.thumbnails?.medium?.url ?? c.snippet.thumbnails?.default?.url ?? '',
        subs: c.statistics?.hiddenSubscriberCount ? null : Number(c.statistics?.subscriberCount) || 0
      })

  const channels = []
  for (const [id, list] of order) {
    const k = known.get(id), i = info.get(id) ?? (k && { name: k.name, handle: k.handle, avatar: k.avatar, subs: k.subs })
    if (!i || isBanned({ id, handle: i.handle })) continue
    const count = {}
    const videos = list
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .filter((v) => (count[v.kind] = (count[v.kind] ?? 0) + 1) <= KEEP)
      .map(({ channel: _, ...v }) => v)
    channels.push({ id, ...i, readAt: readAt.get(id) ?? 0, videos })
    if (channels.length >= MAX_CHANNELS) break
  }
  // a channel stays checked until it is shown; one that lost its last video is checked again later
  const shown = new Set(channels.map((c) => c.id))
  const rest = [...new Set([...watched.keys(), ...known.keys()])].filter((id) => !shown.has(id))
  const all = new Set([...shown, ...rest])
  return { updatedAt: new Date(now).toISOString(), searchedAt, fullAt, step, handles, wholeAt: Object.fromEntries([...wholeAt].filter(([id]) => all.has(id))), watched: Object.fromEntries(rest.map((id) => [id, readAt.get(id) ?? 0])), channels }
}

if (process.argv[2]) {
  if (!KEY) {
    console.error('YOUTUBE_API_KEY is missing: add it in Settings > Secrets and variables > Actions')
    process.exit(1)
  }
  const [, , file, banFile] = process.argv
  // a mistake in the ban file stops the run (the old list stays) instead of bringing banned channels back
  const next = await update(load(file, {}), load(banFile, {}), Date.now(), load('creators-add.json', {}))
  writeFileSync(file, JSON.stringify(next))
  console.log(`${next.channels.length} channels, ${next.channels.reduce((n, c) => n + c.videos.length, 0)} videos`)
}
