// Torrentio (torrentio.strem.fun) through Real-Debrid. With a Real-Debrid
// key in its config path, Torrentio lists only the files Real-Debrid already
// has cached, each with a /resolve/ link that redirects to a direct HTTPS
// download. Those links contain the key, so they stay in this process: the
// renderer gets opaque source ids and asks for one link at a time.
import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DebridStatus, DownloadCandidate, ExternalSubtitle, ResolvedStream, TorrentioPlayable } from '@shared/types'
import { DESKTOP_UA } from '../http'
import { ffmpegDir, planPlayback, probe, type PlaybackPlan } from '../media/ffmpeg'
import { closeRemux, embeddedSubtitles, focusFile, openRemux, remoteSubtitle } from '../media/remux'
import { subdlSearch, subdlText, type SubdlCandidate } from '../subtitles/subdl'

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
  const key = savedToken()
  if (!key) return { connected: false }
  try { return statusFor(await rdUser(key)) } catch (err) { return { connected: true, error: (err as Error).message } }
}

export async function setDebridToken(raw: unknown): Promise<DebridStatus> {
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (!/^[A-Za-z0-9]{20,100}$/.test(key)) throw new Error('That doesn’t look like a Real-Debrid API token.')
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable on this PC.')
  const status = statusFor(await rdUser(key))
  writeFileSync(tokenPath(), safeStorage.encryptString(key))
  token = key
  links.clear()
  return status
}

export function clearDebridToken(): void {
  token = null
  links.clear()
  if (existsSync(tokenPath())) unlinkSync(tokenPath())
}

// ── Streams ──────────────────────────────────────────────────────────
interface TorrentioStream { name?: string; title?: string; url?: string; behaviorHints?: { filename?: string } }

/** Opaque source id → Torrentio /resolve/ URL. Replaced on every lookup. */
const links = new Map<string, { link: string; format: ResolvedStream['format']; release: string }>()

// ── Subtitles from OpenSubtitles (Stremio's addon) ──────────────────
// For files with no subtitle track of their own. Ones made for the same
// release are listed first, since their timing matches.
interface OpenSubtitle { url?: string; lang?: string; movieReleaseName?: string; subtitleFileName?: string; releaseGroup?: string }
let openSubtitles: OpenSubtitle[] = []
const MAX_OPEN_SUBTITLES = 6

async function fetchOpenSubtitles(path: string): Promise<OpenSubtitle[]> {
  try {
    const res = await fetch(`https://opensubtitles-v3.strem.io/subtitles/${path}.json`, {
      headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000)
    })
    const json = (await res.json()) as { subtitles?: OpenSubtitle[] }
    return (json.subtitles ?? []).filter(s => s.lang === 'eng' && typeof s.url === 'string' && /^https:\/\//.test(s.url))
  } catch { return [] }
}

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !/^(the|and|mkv|mp4|srt|zip)$/.test(w)))
/** Release group: "…WEB.H264-CAKES[EZTVx.to].mkv" → "cakes". */
const group = (s: string) => /-([a-z0-9]+)(?:\[[^\]]*\])?(?:\.[a-z0-9]{2,4})?\s*$/i.exec(s.trim())?.[1]?.toLowerCase()

/** Orders subtitles by how well their release names match the playing file; same group first. */
function byRelease<T>(release: string, items: T[], names: (t: T) => string[]): { item: T; same: boolean }[] {
  const mine = words(release)
  const myGroup = group(release.split(' ').pop() ?? release)
  return items.map((item, i) => {
    const list = names(item)
    let score = 0
    for (const w of words(list.join(' '))) if (mine.has(w)) score++
    const same = !!myGroup && list.some(n => group(n) === myGroup || n.toLowerCase() === myGroup)
    return { item, i, score: score + (same ? 10 : 0), same }
  }).sort((a, b) => b.score - a.score || a.i - b.i)
}

const MAX_SUBDL = 6
let subdlCandidates: SubdlCandidate[] = []

/** SubDL (when a key is set) then OpenSubtitles, best match for this file first. */
async function subtitlesFor(release: string, fileUrl: string): Promise<ExternalSubtitle[]> {
  const subdl = await Promise.all(byRelease(release, subdlCandidates, c => c.releases).slice(0, MAX_SUBDL).map(async ({ item, same }, i) => ({
    label: `English · SubDL ${i + 1}${same ? ' (this release)' : ''}${item.hi ? ' · SDH' : ''}`,
    url: await remoteSubtitle(fileUrl, () => subdlText(item)),
    referer: ''
  })))
  const seen = new Set<string>()
  const open = byRelease(release, openSubtitles, s => [s.movieReleaseName ?? '', s.subtitleFileName ?? '', s.releaseGroup ?? ''])
    .filter(x => !seen.has(x.item.url!) && !!seen.add(x.item.url!))
    .slice(0, MAX_OPEN_SUBTITLES)
    .map(({ item, same }, i) => ({ label: `English · OpenSubtitles ${i + 1}${same ? ' (this release)' : ''}`, url: item.url!, referer: '' }))
  return [...subdl, ...open]
}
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
  const key = savedToken()
  if (!key) throw new Error('Connect Real-Debrid in Settings › Servers to use Torrentio.')
  const s = Number(season), e = Number(episode)
  const episodePath = season != null && episode != null
  if (episodePath && !(Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > 0)) throw new Error('Invalid episode.')
  const path = episodePath ? `series/${imdbId}:${s}:${e}` : `movie/${imdbId}`

  const subs = Promise.all([fetchOpenSubtitles(path), episodePath ? subdlSearch(imdbId, s, e) : subdlSearch(imdbId)])
  const res = await fetch(`${BASE}/${OPTIONS}|realdebrid=${key}/stream/${path}.json`, {
    headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(25_000)
  })
  if (!res.ok) throw new Error(`Torrentio returned HTTP ${res.status}.`)
  const json = (await res.json().catch(() => ({}))) as { streams?: TorrentioStream[] }
  ;[openSubtitles, subdlCandidates] = await subs

  links.clear()
  const seen = new Set<string>()
  const all = (json.streams ?? [])
    .map((st, i) => ({ st, d: describe(st, i) }))
    .filter(x => x.d.playable && x.st.url?.startsWith(BASE + '/resolve/'))
  // Dubbed / multi-language files only when there's no English-only one.
  const english = all.filter(x => !x.d.foreign)
  return (english.length ? english : all)
    .sort((a, b) => a.d.rank[0] - b.d.rank[0] || a.d.rank[1] - b.d.rank[1] || a.d.rank[2] - b.d.rank[2] || a.d.rank[3] - b.d.rank[3])
    // Re-uploads of the same release look identical in the menu; keep the best-ranked one.
    .filter(x => !seen.has(x.d.label) && !!seen.add(x.d.label))
    .slice(0, MAX_SOURCES)
    .map(({ st, d }) => {
      const id = `torrentio:${++nextId}`
      const format: ResolvedStream['format'] = d.ext === 'mkv' ? 'mkv' : d.ext === 'webm' ? 'webm' : 'mp4'
      links.set(id, { link: st.url!, format, release: d.release })
      return { id, name: d.label, url: id, requestHeaders: {}, subtitles: [], debrid: true, format, release: d.release, sizeBytes: d.sizeBytes } satisfies ResolvedStream
    })
}

/** As OPTIONS, but listing the files Real-Debrid hasn't got yet too ("[RD download]"). */
const DOWNLOAD_OPTIONS = 'sort=qualitysize|qualityfilter=brremux,dolbyvision,threed,scr,cam|debridoptions=nocatalog'

/** The Real-Debrid token for the download functions in main (never sent to the renderer). */
export const debridToken = () => savedToken()

/**
 * Every file Torrentio finds for a movie or episode, including the ones Real-Debrid doesn't have, for the
 * Download page. Within each quality, files Real-Debrid already has come first, then the most shared.
 */
export async function torrentioDownloadCandidates(imdbId: unknown, season: unknown, episode: unknown): Promise<DownloadCandidate[]> {
  if (typeof imdbId !== 'string' || !/^tt\d{5,10}$/.test(imdbId)) throw new Error('This title has no IMDb id, which Torrentio needs.')
  const key = savedToken()
  if (!key) throw new Error('Connect Real-Debrid in Settings › Servers to download.')
  const s = Number(season), e = Number(episode)
  const episodePath = season != null && episode != null
  if (episodePath && !(Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > 0)) throw new Error('Invalid episode.')
  const path = episodePath ? `series/${imdbId}:${s}:${e}` : `movie/${imdbId}`
  const res = await fetch(`${BASE}/${DOWNLOAD_OPTIONS}|realdebrid=${key}/stream/${path}.json`, {
    headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(25_000)
  })
  if (!res.ok) throw new Error(`Torrentio returned HTTP ${res.status}.`)
  const json = (await res.json().catch(() => ({}))) as { streams?: TorrentioStream[] }
  const all = (json.streams ?? [])
    .map((st, i) => {
      // /resolve/realdebrid/<token>/<hash>/…: the 40-character info hash.
      let hash: string | undefined
      try { hash = /\/([a-f0-9]{40})(?:\/|$)/i.exec(new URL(st.url ?? '').pathname)?.[1]?.toLowerCase() } catch { hash = undefined }
      return { st, d: describe(st, i), hash, cached: /RD\+/.test(st.name ?? '') }
    })
    .filter(x => x.d.playable && !!x.hash && x.st.url?.startsWith(BASE + '/resolve/'))
  const english = all.filter(x => !x.d.foreign)
  const seen = new Set<string>()
  return (english.length ? english : all)
    .sort((a, b) => a.d.rank[0] - b.d.rank[0] || a.d.rank[1] - b.d.rank[1] || a.d.rank[2] - b.d.rank[2] ||
      Number(b.cached) - Number(a.cached) || (b.d.seeders ?? 0) - (a.d.seeders ?? 0) || a.d.rank[3] - b.d.rank[3])
    .filter(x => !seen.has(x.d.label) && !!seen.add(x.d.label))
    .slice(0, 40)
    .map(({ d, hash, cached }) => ({
      name: d.label, release: d.release, hash: hash!, filename: d.filename, cached,
      ...(d.sizeBytes ? { sizeBytes: d.sizeBytes } : {}), ...(d.seeders !== undefined ? { seeders: d.seeders } : {})
    }))
}

/** Torrentio redirects to one of its own short videos when it can't give a link. */
function placeholderError(path: string): string {
  if (/downloading/i.test(path)) return 'Real-Debrid is still downloading this file.'
  if (/infringement/i.test(path)) return 'Real-Debrid has blocked this file.'
  if (/limit/i.test(path)) return 'Your Real-Debrid download limit has been reached.'
  if (/access|premium/i.test(path)) return 'Real-Debrid refused access. Check that your account has premium time.'
  return 'Real-Debrid couldn’t prepare this file.'
}

export async function torrentioResolve(id: unknown): Promise<TorrentioPlayable> {
  const entry = typeof id === 'string' ? links.get(id) : undefined
  const key = savedToken()
  if (!entry || !key) throw new Error('This stream has expired. Reload to try again.')
  // Torrentio adds the torrent to Real-Debrid on this request, then redirects to the download.
  const res = await fetch(entry.link, { redirect: 'manual', headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(45_000) })
  res.body?.cancel().catch(() => {})
  const location = res.headers.get('location')
  if (res.status < 300 || res.status >= 400 || !location) throw new Error(`Real-Debrid couldn’t prepare this file (HTTP ${res.status}).`)
  const target = new URL(location, entry.link)
  if (target.hostname.endsWith('strem.fun')) throw new Error(placeholderError(target.pathname))
  if (target.protocol !== 'https:') throw new Error('Real-Debrid returned an insecure link.')

  // Read the file's real tracks. Chromium plays it directly when it can
  // (seeking uses range requests on Real-Debrid's link); otherwise FFmpeg
  // converts just the audio into a local HLS stream.
  focusFile(target.href)
  const external = await subtitlesFor(entry.release, target.href)
  if (!ffmpegDir()) return { url: target.href, format: entry.format, subtitles: external }
  let plan: PlaybackPlan
  try { plan = planPlayback(await probe(target.href)) } catch (err) {
    // An unplayable codec is final; a failed probe still gets a direct try.
    if (/can’t play|no video/.test((err as Error).message)) throw err
    return { url: target.href, format: entry.format, subtitles: external }
  }
  // The file's own subtitle tracks first (timed for it), then OpenSubtitles.
  const subtitles = [...await embeddedSubtitles(target.href, plan).catch(() => []), ...external]
  if (plan.direct) return { url: target.href, format: /webm/.test(plan.container) ? 'webm' : /matroska/.test(plan.container) ? 'mkv' : 'mp4', subtitles }
  const local = await openRemux(target.href, plan)
  lastDirect = { local, file: target.href }
  return { url: local, format: 'hls', subtitles }
}

/** The Real-Debrid file behind the local stream last opened, so readers that
 *  aren't the player (segment matching) can use it instead of the converter. */
let lastDirect: { local: string; file: string } | null = null
export function directFileFor(url: string): string | null {
  return lastDirect && lastDirect.local === url ? lastDirect.file : null
}

/** The player moved off Torrentio: stop any local conversion. */
export function torrentioRelease(): void { lastDirect = null; closeRemux() }
