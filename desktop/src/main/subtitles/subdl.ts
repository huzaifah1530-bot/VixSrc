// SubDL (subdl.com) subtitles for any playing title, through its API. The API
// needs the user's own free key (subdl.com account panel); it's stored
// encrypted with safeStorage like the Real-Debrid token and never reaches
// the renderer. Downloads are zip files (or single files from packs), which
// main unpacks and serves to the player from the local stream server.
import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { DESKTOP_UA } from '../http'

export interface SubdlStatus { connected: boolean; error?: string }

const keyPath = () => join(app.getPath('userData'), 'subdl.bin')
let key: string | null | undefined

function savedKey(): string | null {
  if (key !== undefined) return key
  try {
    key = safeStorage.isEncryptionAvailable() && existsSync(keyPath()) ? safeStorage.decryptString(readFileSync(keyPath())) : null
  } catch { key = null }
  return key
}

async function api<T>(path: string, params: Record<string, string>, k: string): Promise<T> {
  const url = new URL('https://api.subdl.com/api/v1/' + path)
  for (const [name, value] of Object.entries({ ...params, api_key: k })) url.searchParams.set(name, value)
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(12_000) })
  const json = (await res.json().catch(() => null)) as ({ status?: boolean; error?: string } & T) | null
  if (res.status === 401 || res.status === 403) throw new Error('SubDL rejected this API key.')
  if (!res.ok || !json) throw new Error(`SubDL returned HTTP ${res.status}.`)
  // "No subtitles found" also comes back as status false.
  if (json.status === false && /key/i.test(json.error ?? '')) throw new Error(json.error!)
  return json
}

export async function subdlStatus(): Promise<SubdlStatus> {
  const k = savedKey()
  if (!k) return { connected: false }
  try { await api('me', {}, k); return { connected: true } } catch (err) { return { connected: true, error: (err as Error).message } }
}

export async function setSubdlKey(raw: unknown): Promise<SubdlStatus> {
  const k = typeof raw === 'string' ? raw.trim() : ''
  if (!/^[A-Za-z0-9_-]{10,100}$/.test(k)) throw new Error('That doesn’t look like a SubDL API key.')
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable on this PC.')
  await api('me', {}, k)
  writeFileSync(keyPath(), safeStorage.encryptString(k))
  key = k
  return { connected: true }
}

export function clearSubdlKey(): void {
  key = null
  if (existsSync(keyPath())) unlinkSync(keyPath())
}

// ── Search ───────────────────────────────────────────────────────────
interface SubdlFile { name?: string; release_name?: string; season?: number; episode?: number; language?: string; hi?: boolean; format?: string; url?: string }
interface SubdlSubtitle {
  release_name?: string; name?: string; url?: string; lang?: string; language?: string; hi?: boolean
  season?: number; episode?: number | null; episode_from?: number | null; episode_end?: number | null; full_season?: boolean
  releases?: string[]; unpack_files?: SubdlFile[]
}

export interface SubdlCandidate {
  /** Names this subtitle was made for, used to match the playing file. */
  releases: string[]
  hi: boolean
  /** Download path on dl.subdl.com: a zip, or one file inside a pack. */
  path: string
  /** Pick this episode out of a season pack. */
  episode?: { season: number; episode: number }
}

/** What SubDL is searched for: an IMDb id, or (anime has none) a title and optional year. */
export type SubdlTarget = { imdbId: string } | { title: string; year?: string }

/** English SubDL subtitles for a movie or an episode; empty without a key or on any failure. */
export async function subdlSearch(target: SubdlTarget, season?: number, episode?: number): Promise<SubdlCandidate[]> {
  const k = savedKey()
  if (!k) return []
  const tv = season !== undefined && episode !== undefined
  try {
    const json = await api<{ subtitles?: SubdlSubtitle[] }>('subtitles', {
      ...('imdbId' in target ? { imdb_id: target.imdbId } : { film_name: target.title, ...(target.year ? { year: target.year } : {}) }),
      type: tv ? 'tv' : 'movie', languages: 'EN', subs_per_page: '30', releases: '1', unpack: '1', client: 'custom_integration',
      ...(tv ? { season_number: String(season), episode_number: String(episode) } : {})
    }, k)
    const out: SubdlCandidate[] = []
    for (const s of json.subtitles ?? []) {
      if (!s.url || !/^\/subtitle\//.test(s.url)) continue
      const releases = [...(s.releases ?? []), s.release_name ?? '', s.name ?? ''].filter(Boolean)
      if (tv && (s.full_season || (s.episode_from && s.episode_end && s.episode_from !== s.episode_end))) {
        // A season pack: take this episode's own file when SubDL lists it.
        const file = s.unpack_files?.find(f => f.episode === episode && (f.season ?? season) === season && /^\/subtitle\//.test(f.url ?? '') && /srt|vtt/i.test(f.format ?? f.name ?? ''))
        if (file) out.push({ releases: [file.release_name ?? '', file.name ?? '', ...releases].filter(Boolean), hi: !!(file.hi ?? s.hi), path: file.url! })
        else out.push({ releases, hi: !!s.hi, path: s.url, episode: { season: season!, episode: episode! } })
        continue
      }
      if (tv && s.episode && s.episode !== episode) continue
      out.push({ releases, hi: !!s.hi, path: s.url })
    }
    return out
  } catch { return [] }
}

// ── Download ─────────────────────────────────────────────────────────
/** Entries of a zip archive (stored or deflated), by name. */
function unzip(buf: Buffer): { name: string; data: Buffer }[] {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  if (eocd < 0) return []
  const count = buf.readUInt16LE(eocd + 10)
  let at = buf.readUInt32LE(eocd + 16)
  const out: { name: string; data: Buffer }[] = []
  for (let i = 0; i < count && at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(at + 10)
    const size = buf.readUInt32LE(at + 20)
    const nameLen = buf.readUInt16LE(at + 28), extraLen = buf.readUInt16LE(at + 30), commentLen = buf.readUInt16LE(at + 32)
    const local = buf.readUInt32LE(at + 42)
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen)
    at += 46 + nameLen + extraLen + commentLen
    if (buf.readUInt32LE(local) !== 0x04034b50 || size > 20 * 1024 * 1024) continue
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const raw = buf.subarray(start, start + size)
    try { out.push({ name, data: method === 0 ? raw : method === 8 ? inflateRawSync(raw) : Buffer.alloc(0) }) } catch { /* skip */ }
  }
  return out
}

/** Subtitle text as UTF-8, falling back to Windows-1252 for older files. */
function decode(data: Buffer): string {
  const utf8 = new TextDecoder('utf-8').decode(data).replace(/^\uFEFF/, '')
  return utf8.includes('\uFFFD') ? new TextDecoder('windows-1252').decode(data) : utf8
}

/** Downloads a candidate and returns SRT/WebVTT text the player can parse. */
export async function subdlText(c: SubdlCandidate): Promise<string> {
  const res = await fetch('https://dl.subdl.com' + c.path, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`SubDL download failed (HTTP ${res.status}).`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.readUInt32LE(0) !== 0x04034b50) return decode(buf)
  const files = unzip(buf).filter(f => /\.(srt|vtt)$/i.test(f.name) && f.data.length > 0)
  if (!files.length) throw new Error('This SubDL download has no SRT subtitles.')
  const tag = c.episode ? new RegExp(`s0*${c.episode.season}[ ._-]*e0*${c.episode.episode}(?!\\d)|\\b0*${c.episode.season}x0*${c.episode.episode}(?!\\d)`, 'i') : null
  const pick = (tag && files.find(f => tag.test(f.name))) || (tag ? null : files.sort((a, b) => b.data.length - a.data.length)[0])
  if (!pick) throw new Error('This SubDL pack doesn’t have the episode.')
  return decode(pick.data)
}
