// Torrentio (torrentio.strem.fun) through Real-Debrid. With a Real-Debrid
// key in its config path, Torrentio lists only the files Real-Debrid already
// has cached, each with a /resolve/ link that redirects to a direct HTTPS
// download. Those links contain the key, so they stay in this process: the
// renderer gets opaque source ids and asks for one link at a time.
import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DebridStatus, ResolvedStream, TorrentioPlayable } from '@shared/types'
import { DESKTOP_UA } from '../http'
import { ffmpegDir, planPlayback, probe, type PlaybackPlan } from '../media/ffmpeg'
import { closeRemux, embeddedSubtitles, focusFile, forgetSubtitles, openRemux, remuxKeyframes, remuxedLines, retagRemux } from '../media/remux'
import { openCached, releaseCached, UpstreamError, type CacheHandle } from '../media/fileCache'
import { attachSaved, beginFileCache, findSaved, sideUrl } from '../resumeCache/files'
import { findThirdParty, thirdPartyTracks, type ThirdPartyCandidates } from '../subtitles/thirdParty'
import { clearTunnel, saveTunnel, tunnelConfig, tunnelErrorMessage, tunnelStatus } from './tunnel'
import { deviceHeader } from '../device'

const BASE = 'https://torrentio.strem.fun'
// Remuxes are huge and carry TrueHD/DTS; Dolby Vision-only, 3D and cam
// copies don't play properly in Chromium. Uncached files are hidden.
const OPTIONS = 'sort=qualitysize|qualityfilter=brremux,dolbyvision,threed,scr,cam|debridoptions=nodownloadlinks,nocatalog'
const MAX_SOURCES = 25

// ── Token storage (encrypted with safeStorage, never sent to the renderer) ──
const tokenPath = () => join(app.getPath('userData'), 'realdebrid.bin')
let token: string | null | undefined // undefined = not read yet

function savedToken(): string | null {
  if (token !== undefined) return token
  try {
    token = safeStorage.isEncryptionAvailable() && existsSync(tokenPath())
      ? safeStorage.decryptString(readFileSync(tokenPath()))
      : null
  } catch { token = null }
  return token
}

interface RdUser { username?: string; type?: string; expiration?: string }

async function rdJson<T>(path: string, key: string): Promise<T> {
  const res = await fetch('https://api.real-debrid.com/rest/1.0/' + path, {
    headers: { Authorization: `Bearer ${key}`, 'User-Agent': DESKTOP_UA },
    signal: AbortSignal.timeout(15_000)
  })
  if (res.status === 401) throw new Error('Real-Debrid rejected this token.')
  if (res.status === 403) throw new Error('Real-Debrid refused this request. Check that your account has premium time.')
  if (!res.ok) throw new Error(`Real-Debrid returned HTTP ${res.status}.`)
  return (await res.json()) as T
}
const rdUser = (key: string) => rdJson<RdUser>('user', key)

const statusFor = (u: RdUser): DebridStatus =>
  ({ connected: true, username: u.username, premium: u.type === 'premium', expiration: u.expiration ?? null })

export async function debridStatus(): Promise<DebridStatus> {
  if (tunnelConfig()) return tunnelStatus()
  const key = savedToken()
  if (!key) return { connected: false }
  try { return { ...statusFor(await rdUser(key)), via: 'key' } } catch (err) { return { connected: true, via: 'key', error: (err as Error).message } }
}

/**
 * How Torrentio and Real-Debrid are reached. Through a Vela Tunnel they have the same addresses on the tunnel's
 * origin, with the tunnel's password where the Real-Debrid key would be, so every call is made the same way.
 */
export interface Connection {
  /** Where Torrentio's list and `/resolve/` links live. */
  origin: string
  /** The Real-Debrid key, or the tunnel's password. */
  secret: string
  /** Real-Debrid's API, ending in a slash. */
  rdApi: string
  tunnel: boolean
}
export function connection(): Connection | null {
  const t = tunnelConfig()
  if (t) return { origin: t.address, secret: t.password, rdApi: `${t.address}/rest/1.0/`, tunnel: true }
  const key = savedToken()
  return key ? { origin: BASE, secret: key, rdApi: 'https://api.real-debrid.com/rest/1.0/', tunnel: false } : null
}
const NOT_CONNECTED = 'Connect Real-Debrid or a Vela Tunnel in Settings › Servers to use Torrentio.'

/** What went wrong with a list request: the tunnel explains itself, Torrentio only has a status. */
async function listError(res: Response, conn: Connection): Promise<Error> {
  return new Error(conn.tunnel ? await tunnelErrorMessage(res) : `Torrentio returned HTTP ${res.status}.`)
}
const unreachable = (conn: Connection) => conn.tunnel
  ? new Error(`Couldn’t reach the tunnel at ${conn.origin}. Is the laptop on?`)
  : new Error('Couldn’t reach Torrentio.')

/** Uses a Vela Tunnel instead of a Real-Debrid token: checks it, then forgets any saved token. */
export async function setTunnelConnection(address: unknown, password: unknown): Promise<DebridStatus> {
  const status = await saveTunnel(address, password)
  token = null
  if (existsSync(tokenPath())) unlinkSync(tokenPath())
  links.clear()
  return status
}

export async function setDebridToken(raw: unknown): Promise<DebridStatus> {
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (!/^[A-Za-z0-9]{20,100}$/.test(key)) throw new Error('That doesn’t look like a Real-Debrid API token.')
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable on this PC.')
  const status = statusFor(await rdUser(key))
  writeFileSync(tokenPath(), safeStorage.encryptString(key))
  token = key
  clearTunnel() // one way of reaching Real-Debrid at a time
  links.clear()
  return { ...status, via: 'key' }
}

export function clearDebridToken(): void {
  token = null
  clearTunnel()
  links.clear()
  if (existsSync(tokenPath())) unlinkSync(tokenPath())
}

// ── Streams ──────────────────────────────────────────────────────────
interface TorrentioStream { name?: string; title?: string; url?: string; behaviorHints?: { filename?: string } }

/** Opaque source id → Torrentio /resolve/ URL. Replaced on every lookup. */
const links = new Map<string, { link: string; format: ResolvedStream['format']; release: string }>()

// Third-party subtitles (SubDL, OpenSubtitles) for this lookup, listed best match for the playing file first.
let thirdParty: ThirdPartyCandidates = { open: [], subdl: [] }

let nextId = 0

const GOOD_AUDIO = /\b(AAC|Opus|MP3|FLAC)\b/i
// Chromium can't decode these, so the video plays without sound.
const BAD_AUDIO = /\b(DDP|DD\+|E-?AC-?3|AC-?3|DD[\s.]?[257][\s.]?[01]|DTS|TrueHD|Atmos)/i
const UNPLAYABLE = new Set(['avi', 'wmv', 'flv', 'ts', 'm2ts', 'iso', 'rar', 'zip'])
/** Dubbed / multi-language releases, whose default audio track is often not English. */
const FOREIGN_TAGS = /\b(MULTi|DUAL|ITA|iTALiAN|FRENCH|TRUEFRENCH|VFF|VFQ|VOSTFR|GERMAN|RUS|UKR|HINDI|TAMIL|TELUGU|LATINO|SPANISH|ESP|CASTELLANO|POLISH|PLDUB|DUBBED|KOREAN|CZECH|TURKISH|ARABIC|PORTUGUESE|BRAZILIAN|NORDIC)\b/i

function isForeign(text: string, languages: string): boolean {
  if (/multi audio/i.test(languages)) return true
  // Torrentio lists audio languages as flags; English-only releases have none.
  if (/\p{Regional_Indicator}/u.test(languages.replaceAll('🇬🇧', ''))) return true
  if (/\p{Script=Cyrillic}/u.test(text)) return true
  return FOREIGN_TAGS.test(text)
}

/** "3.67 GB" → bytes (Torrentio counts in powers of 1024). */
function sizeToBytes(size: string | undefined): number | undefined {
  const m = /^([\d.]+)\s*([KMGT])B$/i.exec((size ?? '').trim())
  if (!m) return undefined
  const bytes = Number(m[1]) * 1024 ** ('KMGT'.indexOf(m[2].toUpperCase()) + 1)
  return Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : undefined
}

function describe(s: TorrentioStream, order: number) {
  const lines = (s.title ?? '').split('\n').map(l => l.trim()).filter(Boolean)
  const infoAt = lines.findIndex(l => /💾|👤/u.test(l))
  const release = (infoAt >= 0 ? lines.slice(0, infoAt) : lines).join(' ')
  const info = infoAt >= 0 ? lines[infoAt] : ''
  const languages = infoAt >= 0 ? lines.slice(infoAt + 1).join(' ') : ''
  let filename = s.behaviorHints?.filename ?? ''
  if (!filename) try { filename = decodeURIComponent(new URL(s.url!).pathname.split('/').pop() ?? '') } catch { /* none */ }
  const text = `${release} ${filename}`
  const ext = /\.([a-z0-9]{2,4})$/i.exec(filename)?.[1]?.toLowerCase() ?? ''

  const resolution = ((s.name ?? '').split('\n')[1] ?? '').trim().replace(/^4k/i, '4K')
  const source = sourceTag(text)
  const codec = /\b(x265|h\.?265|HEVC)\b/i.test(text) ? 'HEVC' : /\bAV1\b/i.test(text) ? 'AV1' : /\b(x264|h\.?264|AVC)\b/i.test(text) ? 'H.264' : undefined
  const good = GOOD_AUDIO.test(text) || /\bYTS\b/i.test(text) // YTS encodes are AAC
  const bad = BAD_AUDIO.test(text)
  const audioTag = (bad ? BAD_AUDIO.exec(text) : GOOD_AUDIO.exec(text))?.[1]?.toUpperCase()
  const size = /💾\s*([\d.]+\s*[KMGT]B)/u.exec(info)?.[1]
  const foreign = isForeign(text, languages)

  // Known-good audio plays as the original file; anything else needs FFmpeg
  // to convert the audio, so it ranks a little lower (more work, same picture).
  const direct = good && !bad
  const resRank = (/1080/.test(resolution) ? 0 : /720/.test(resolution) ? 1 : /4K|2160/i.test(resolution) ? 2 : /480/.test(resolution) ? 3 : 4) +
    (/HDR|DV/i.test(resolution) ? 0.5 : 0) // HDR looks washed out on most SDR screens
  return {
    // Remuxes (untouched Blu-ray, 20–40 GB) carry TrueHD/DTS; Torrentio's
    // `brremux` filter misses 1080p ones.
    playable: !!s.url && !UNPLAYABLE.has(ext) && !/\bREMUX\b/i.test(text),
    ext,
    foreign,
    release: text,
    filename,
    sizeBytes: sizeToBytes(size),
    /** People sharing the torrent, as Torrentio reports it. */
    seeders: (() => { const n = Number(/👤\s*(\d+)/u.exec(info)?.[1]); return Number.isFinite(n) ? n : undefined })(),
    label: [resolution || 'Unknown quality', source?.label, codec, audioTag, size, foreign ? 'Multi-language' : undefined].filter(Boolean).join(' · '),
    // Resolution first, then how the release was made (BluRay > WEB-DL >
    // WEBRip > HDTV), then audio Chromium plays as it is and video codec.
    rank: [resRank, source?.tier ?? UNTAGGED_TIER, (direct ? 0 : 0.5) + (codec === 'HEVC' ? 0.25 : 0), order]
  }
}

/**
 * How a release was made, best first. Remuxes are dropped (too big) and
 * cam / telesync copies are filtered by Torrentio.
 */
const SOURCE_TIERS: [RegExp, string, number][] = [
  [/\b(Blu-?Ray|BDRip)\b/i, 'BluRay', 0],
  [/\bBRRip\b/i, 'BRRip', 0.5],
  [/\bWEB-?DL\b/i, 'WEB-DL', 1],
  [/\bWEB-?Rip\b/i, 'WEBRip', 2],
  // Scene "WEB" releases are untouched streaming-service downloads.
  [/[\s.[(_-]WEB[\s.\])_-]/i, 'WEB', 1],
  [/\bHDTV\b/i, 'HDTV', 3],
  [/\b(DVDRip|HDRip)\b/i, 'DVDRip', 3.5]
]
const UNTAGGED_TIER = 2.5

function sourceTag(text: string): { label: string; tier: number } | undefined {
  for (const [re, label, tier] of SOURCE_TIERS) if (re.test(text)) return { label, tier }
  return undefined
}

export async function torrentioStreams(imdbId: unknown, season: unknown, episode: unknown): Promise<ResolvedStream[]> {
  if (typeof imdbId !== 'string' || !/^tt\d{5,10}$/.test(imdbId)) throw new Error('This title has no IMDb id, which Torrentio needs.')
  const conn = connection()
  if (!conn) throw new Error(NOT_CONNECTED)
  const s = Number(season), e = Number(episode)
  const episodePath = season != null && episode != null
  if (episodePath && !(Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > 0)) throw new Error('Invalid episode.')
  const path = episodePath ? `series/${imdbId}:${s}:${e}` : `movie/${imdbId}`

  const subs = findThirdParty(episodePath ? { imdbId, season: s, episode: e } : { imdbId })
  const listed = await cachedFiles(conn, path)
  thirdParty = await subs

  links.clear()
  return listed
    .map(({ st, d }) => {
      const id = `torrentio:${++nextId}`
      const format: ResolvedStream['format'] = d.ext === 'mkv' ? 'mkv' : d.ext === 'webm' ? 'webm' : 'mp4'
      links.set(id, { link: st.url!, format, release: d.release })
      return { id, name: d.label, url: id, requestHeaders: {}, subtitles: [], debrid: true, format, release: d.release, sizeBytes: d.sizeBytes } satisfies ResolvedStream
    })
}

/** A file in Torrentio's list: what it said, and what Vela made of it. */
export interface ListedFile { st: TorrentioStream; d: ReturnType<typeof describe> }

/** `series/tt…:1:2` or `movie/tt…` for a title, or null when the ids aren't valid. */
export function titlePath(imdbId: unknown, season?: unknown, episode?: unknown): string | null {
  if (typeof imdbId !== 'string' || !/^tt\d{5,10}$/.test(imdbId)) return null
  if (season == null || episode == null) return `movie/${imdbId}`
  const s = Number(season), e = Number(episode)
  return Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > 0 ? `series/${imdbId}:${s}:${e}` : null
}

/**
 * The files Real-Debrid has for a title, best first, as the player lists them (English-only releases unless there are
 * none, one of each label). Used by the player and by downloads, which keep their own links.
 */
export async function cachedFiles(conn: Connection, path: string): Promise<ListedFile[]> {
  const res = await fetch(`${conn.origin}/${OPTIONS}|realdebrid=${conn.secret}/stream/${path}.json`, {
    headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json', ...(conn.tunnel ? { 'X-Vela-Device': deviceHeader() } : {}) },
    signal: AbortSignal.timeout(25_000)
  }).catch(() => { throw unreachable(conn) })
  if (!res.ok) throw await listError(res, conn)
  const json = (await res.json().catch(() => ({}))) as { streams?: TorrentioStream[] }
  const seen = new Set<string>()
  const all = (json.streams ?? [])
    .map((st, i) => ({ st, d: describe(st, i) }))
    .filter(x => x.d.playable && isResolveLink(x.st.url, conn))
  // Dubbed / multi-language files only when there's no English-only one.
  const english = all.filter(x => !x.d.foreign)
  return (english.length ? english : all)
    .sort((a, b) => a.d.rank[0] - b.d.rank[0] || a.d.rank[1] - b.d.rank[1] || a.d.rank[2] - b.d.rank[2] || a.d.rank[3] - b.d.rank[3])
    // Re-uploads of the same release look identical in the menu; keep the best-ranked one.
    .filter(x => !seen.has(x.d.label) && !!seen.add(x.d.label))
    .slice(0, MAX_SOURCES)
}

/** An address's origin as `URL` writes it (no default port), or '' when it isn't one. */
function originOf(url: string): string {
  try { return new URL(url).origin } catch { return '' }
}
/** The tunnel's saved address (which always has a port) as the origin its links use. */
const sameOrigin = (origin: string) => originOf(origin) || origin

/**
 * A `/resolve/` link on the connection's own address. The tunnel writes its links with the address the request was
 * sent to, which leaves out a default port (:443), so the origins are compared as `URL` writes them.
 */
function isResolveLink(url: string | undefined, conn: Connection): boolean {
  try { const u = new URL(url ?? ''); return u.origin === sameOrigin(conn.origin) && u.pathname.startsWith('/resolve/') } catch { return false }
}

/**
 * Where a list entry's `/resolve/` link leads: the file's address, checked to be the tunnel's own (or https from
 * Real-Debrid). `download`: through a tunnel, ask for a download link (it needs the password's permission).
 */
export async function resolveLink(conn: Connection, link: string, download = false): Promise<URL> {
  const url = download && conn.tunnel ? `${link}${link.includes('?') ? '&' : '?'}dl=1` : link
  const res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': DESKTOP_UA, ...(conn.tunnel ? { 'X-Vela-Device': deviceHeader() } : {}) }, signal: AbortSignal.timeout(45_000) }).catch(() => { throw unreachable(conn) })
  // The tunnel says why it refused (wrong or turned-off password, no key saved, no download permission); Torrentio only has a status.
  if (conn.tunnel && res.status >= 400) throw new Error(await tunnelErrorMessage(res))
  res.body?.cancel().catch(() => {})
  const location = res.headers.get('location')
  if (res.status < 300 || res.status >= 400 || !location) throw new Error(`Real-Debrid couldn’t prepare this file (HTTP ${res.status}).`)
  const target = new URL(location, link)
  if (target.hostname.endsWith('strem.fun')) throw new Error(placeholderError(target.pathname))
  // Through the tunnel the file is on the tunnel itself (plain http until it has https); direct, it must be https.
  if (conn.tunnel ? target.origin !== sameOrigin(conn.origin) : target.protocol !== 'https:') throw new Error(conn.tunnel ? 'The tunnel sent a link that isn’t its own.' : 'Real-Debrid returned an insecure link.')
  return target
}

/** Torrentio redirects to one of its own short videos when it can't give a link. */
function placeholderError(path: string): string {
  if (/downloading/i.test(path)) return 'Real-Debrid is still downloading this file.'
  if (/infringement/i.test(path)) return 'Real-Debrid has blocked this file.'
  if (/limit/i.test(path)) return 'Your Real-Debrid download limit has been reached.'
  if (/access|premium/i.test(path)) return 'Real-Debrid refused access. Check that your account has premium time.'
  return 'Real-Debrid couldn’t prepare this file.'
}

export async function torrentioResolve(id: unknown, resumeKey?: unknown): Promise<TorrentioPlayable> {
  const entry = typeof id === 'string' ? links.get(id) : undefined
  const conn = connection()
  if (!entry || !conn) throw new Error('This stream has expired. Reload to try again.')
  // Torrentio adds the torrent to Real-Debrid on this request, then redirects to the download.
  const target = await resolveLink(conn, entry.link)

  // Everything that reads the file (probe, keyframe index, remux runs, subtitles, the segment scanner, Chromium)
  // reads it from the local cache, so each byte is downloaded once. The cache knows the file by its info hash and
  // name: a reload's new link reuses what was downloaded. With the resume cache on, that cache reads the file
  // through the resume cache's local server, which keeps what is downloaded for next time.
  const name = fileName(target)
  const file = `${infoHash(entry.link) ?? target.origin}|${name}`
  const resume = typeof resumeKey === 'string' && resumeKey.length > 0 && resumeKey.length <= 200 ? resumeKey : undefined

  // Resume cache: this episode is already playing from what was saved last time, from this same file. The file takes
  // over without the player noticing (same local address).
  const restored = resume ? findSaved(resume, entry.release) : null
  if (restored) {
    // The saved copy reads on from the app's download cache, which asks the tunnel for bounded pieces only as they're
    // needed: player → Quick Resume → download cache → tunnel, never the player's open-ended reads straight to it.
    // The cache is opened now that the file is known (its identity and link). If it can't be, the link itself.
    let from = target.href
    let tag = conn.tunnel
    try {
      from = (await openCached(target.href, file, name, conn.tunnel)).url('resume')
      tag = false
    } catch { /* read the link itself */ }
    attachSaved(restored, from, tag)
    // Readers other than the player (the scanner, subtitle tracks, caption sync, a probe) read the saved file through
    // the same session, so nothing is downloaded twice, and say so, so what they read isn't taken for the viewer's run.
    const side = (reader: string) => sideUrl(restored.fileUrl, reader)
    // The converter has to carry the file's identity before `focusFile` (which keeps only that file's converters and
    // caption sync), and before `remuxedLines` looks the converter up by it.
    if (restored.format === 'hls') retagRemux(restored.url, file)
    lastDirect = { local: restored.url, file: side('scan') }
    focusFile(file)
    forgetSubtitles(file)
    // Saved copies made before the plan was kept for files played as they are: read it from the saved header.
    const plan = restored.plan ?? (ffmpegDir() ? await probe(side('probe')).then(planPlayback).catch(() => null) : null)
    const sync = plan ? { file, url: side('sync'), plan, ownLines: (stream: number) => remuxedLines(file, stream) } : undefined
    const external = await thirdPartyTracks(thirdParty, entry.release, file, sync)
    const subs = plan ? await embeddedSubtitles(file, side('sub'), plan).catch(() => []) : []
    return { url: restored.url, format: restored.format as ResolvedStream['format'], subtitles: [...subs, ...external], resumeId: restored.id }
  }

  // Files tried before stay in the download cache until the player closes or the title changes, so going back to
  // one (or reloading) downloads nothing again.
  focusFile(file)
  forgetSubtitles(file)
  // Without the file's tracks (it couldn't be read), third-party subtitles play as they were downloaded.
  const untimed = () => thirdPartyTracks(thirdParty, entry.release, file)
  // With the resume cache on, the cache reads the file through it. If that can't be opened, it reads the link itself.
  let saved = resume ? await beginFileCache(resume, target.href, entry.release, conn.tunnel) : null
  let cache: CacheHandle | undefined
  let failure: unknown
  for (const via of saved ? [saved.url, target.href] : [target.href]) {
    try {
      // Tagged whichever way it goes: through Quick Resume, the pass-through hands the purpose on to the tunnel.
      cache = await openCached(via, file, name, conn.tunnel)
      break
    } catch (err) {
      failure = err
      if (saved && via === saved.url) { saved.discard(); saved = null }
    }
  }
  if (!cache) {
    const status = failure instanceof UpstreamError ? failure.status : 0
    if (status === 404 || status === 410) throw new Error('Real-Debrid no longer has this link. Try again.')
    if (status === 401 || status === 403) throw new Error(conn.tunnel ? 'The tunnel refused this file. Its password may have been turned off.' : 'Real-Debrid refused this file.')
    // Unreachable through the cache: let Chromium try the link itself.
    return { url: target.href, format: entry.format, subtitles: await untimed() }
  }
  const opened = cache
  const resumed = saved
  if (resumed) void resumed.follow(opened).catch(() => {})
  const play = (format: ResolvedStream['format']) => {
    resumed?.setFormat(format ?? 'mp4')
    return { url: opened.url('play'), format, ...(resumed ? { resumeId: resumed.id } : {}) }
  }
  if (!ffmpegDir()) return { ...play(entry.format), subtitles: await untimed() }
  // Read the file's real tracks. Chromium plays it directly when it can;
  // otherwise FFmpeg converts just the audio into a local HLS stream.
  let plan: PlaybackPlan
  try { plan = planPlayback(await probe(opened.url('probe'))) } catch (err) {
    // An unplayable codec is final; a failed probe still gets a direct try.
    if (/can’t play|no video/.test((err as Error).message)) { resumed?.discard(); throw err }
    return { ...play(entry.format), subtitles: await untimed() }
  }
  // Third-party subtitles are lined up with this file when turned on: its sound, or the lines of its own
  // subtitle track that the remux runs have read.
  const external = await thirdPartyTracks(thirdParty, entry.release, file, { file, url: opened.url('sync'), plan, ownLines: stream => remuxedLines(file, stream) })
  // The file's own subtitle tracks first (timed for it), then third-party ones.
  const subtitles = [...await embeddedSubtitles(file, opened.url('sub'), plan).catch(() => []), ...external]
  if (plan.direct) {
    resumed?.setPlan(plan)
    return { ...play(/webm/.test(plan.container) ? 'webm' : /matroska/.test(plan.container) ? 'mkv' : 'mp4'), subtitles }
  }
  const local = await openRemux(file, opened.url('remux'), plan)
  lastDirect = { local, file: opened.url('scan') }
  resumed?.setConverted(local, plan, remuxKeyframes(local) ?? null)
  return { url: local, format: 'hls', subtitles, ...(resumed ? { resumeId: resumed.id } : {}) }
}

/** The 40-character info hash in a Torrentio link (/resolve/realdebrid/<token>/<hash>/…). */
export function infoHash(link: string): string | null {
  try { return /\/([a-f0-9]{40})(?:\/|$)/i.exec(new URL(link).pathname)?.[1]?.toLowerCase() ?? null } catch { return null }
}

/** The file name at the end of a Real-Debrid or tunnel link. */
function fileName(url: URL): string {
  const last = url.pathname.split('/').pop() ?? ''
  try { return decodeURIComponent(last) || 'video' } catch { return last || 'video' }
}

/** The file behind the local stream last opened (the cache's address, or the link for a saved copy), so readers that
 *  aren't the player (segment matching) can read it instead of the converter. */
let lastDirect: { local: string; file: string } | null = null
export function directFileFor(url: string): string | null {
  return lastDirect && lastDirect.local === url ? lastDirect.file : null
}

/**
 * The player moved off Torrentio: stop any local conversion and drop the cache. `keepFiles`: the same episode is being
 * loaded again (Reload), so what was downloaded stays.
 */
export function torrentioRelease(keepFiles = false): void {
  lastDirect = null
  closeRemux()
  if (!keepFiles) releaseCached()
}
