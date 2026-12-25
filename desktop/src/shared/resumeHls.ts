// HLS playlists for the resume cache (port of iOS Services/Cache/ResumeCachePlaylist.swift).
//
// A playlist is rewritten so every file it points at goes through the local cache server, under a name that depends
// only on where the file sits in the playlist, not on its address. The same episode therefore has the same names
// every time, even when the host hands out new signed addresses.
//
//   m.m3u8             the playlist the player starts from (master or media)
//   v<i>.m3u8          the i-th variant of a master;  r<j>.m3u8  the j-th audio/subtitle rendition
//   <stem>-s<n>.<ext>  the n-th segment of the playlist <stem>;  <stem>-map<k>.<ext>  init segments;  <stem>-key<k>.key  keys

export type RefKind = 'playlist' | 'segment' | 'key' | 'map'

export interface HlsRef { name: string; url: string; kind: RefKind }

export interface ParsedPlaylist {
  /** The playlist with local names in place of addresses. */
  text: string
  refs: HlsRef[]
  isMaster: boolean
  /** A media playlist that ends (#EXT-X-ENDLIST). Live playlists aren't cached. */
  isComplete: boolean
  /** Media playlists: the length of each segment. */
  durations: number[]
  /** Masters: the renditions that are subtitles or captions ("r1.m3u8"). They pass through but are never kept. */
  subtitleRenditions: string[]
  /** Masters: each variant's bandwidth and size ("5000000|1920x1080"), to tell whether it is the one that was saved. */
  variantInfo: Record<string, string>
  /** Why this playlist can't go through the cache, if it can't. */
  unsupported?: string
}

export const MASTER_NAME = 'm.m3u8'

export const stemOf = (playlist: string) => (playlist.endsWith('.m3u8') ? playlist.slice(0, -5) : playlist)

/** The playlist that lists a file: "v0-s12.ts" → "v0.m3u8"; the variants and renditions → the master. */
export function ownerOf(name: string): string {
  if (name.endsWith('.m3u8')) return MASTER_NAME
  const dash = name.indexOf('-')
  return (dash >= 0 ? name.slice(0, dash) : name) + '.m3u8'
}

/**
 * Where `KEY=value` or `KEY="value"` sits in a tag line. The name has to start the list or follow a comma, so
 * BANDWIDTH doesn't match AVERAGE-BANDWIDTH.
 */
function locate(key: string, line: string): { start: number; value: string; end: number } | null {
  let from = 0
  for (;;) {
    const at = line.indexOf(key + '=', from)
    if (at < 0) return null
    from = at + key.length + 1
    if (at > 0 && line[at - 1] !== ',' && line[at - 1] !== ':') continue
    if (line[from] === '"') {
      const close = line.indexOf('"', from + 1)
      if (close < 0) return null
      return { start: at, value: line.slice(from + 1, close), end: close + 1 }
    }
    const comma = line.indexOf(',', from)
    const end = comma < 0 ? line.length : comma
    return { start: at, value: line.slice(from, end), end }
  }
}

export const attribute = (key: string, line: string) => locate(key, line)?.value ?? null

function replacing(key: string, line: string, value: string): string {
  const spot = locate(key, line)
  return spot ? `${line.slice(0, spot.start)}${key}="${value}"${line.slice(spot.end)}` : line
}

function removing(key: string, line: string): string {
  const spot = locate(key, line)
  if (!spot) return line
  let head = line.slice(0, spot.start)
  let tail = line.slice(spot.end)
  if (tail.startsWith(',')) tail = tail.slice(1)
  else if (head.endsWith(',')) head = head.slice(0, -1)
  return head + tail
}

function fileExtension(url: string, fallback: string): string {
  let path = url
  try { path = new URL(url).pathname } catch { /* keep as is */ }
  const dot = path.lastIndexOf('.')
  const ext = dot >= 0 ? path.slice(dot + 1).toLowerCase() : ''
  return ext && ext.length <= 5 && /^[a-z0-9]+$/.test(ext) ? ext : fallback
}

/** `#EXTINF:9.009,title` → 9.009 */
function durationOf(line: string): number {
  const colon = line.indexOf(':')
  if (colon < 0) return 0
  const n = Number.parseFloat(line.slice(colon + 1))
  return Number.isFinite(n) ? n : 0
}

function resolve(reference: string, base: string): string | null {
  try { return new URL(reference, base).href } catch { return null }
}

export function parsePlaylist(source: string, base: string, name: string): ParsedPlaylist {
  const result: ParsedPlaylist = { text: '', refs: [], isMaster: false, isComplete: false, durations: [], subtitleRenditions: [], variantInfo: {} }
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  result.isMaster = lines.some(l => l.startsWith('#EXT-X-STREAM-INF'))
  if (!lines[0]?.replace(/^\uFEFF/, '').startsWith('#EXTM3U')) { result.unsupported = 'not a playlist'; return result }

  const stem = stemOf(name)
  const out: string[] = []
  let variants = 0, renditions = 0, segments = 0, maps = 0, keys = 0
  let expectVariant = false, expectSegment = false
  let pendingInfo = ''

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (!line.startsWith('#')) {
      const url = resolve(line, base)
      if (!url) { result.unsupported = 'bad address'; return result }
      if (expectVariant) {
        const local = `v${variants++}.m3u8`
        result.variantInfo[local] = pendingInfo
        result.refs.push({ name: local, url, kind: 'playlist' })
        out.push(local)
        expectVariant = false
      } else if (expectSegment) {
        const local = `${stem}-s${segments++}.${fileExtension(url, 'ts')}`
        result.refs.push({ name: local, url, kind: 'segment' })
        out.push(local)
        expectSegment = false
      } else {
        result.unsupported = 'an address with no tag'
        return result
      }
      continue
    }

    if (line.startsWith('#EXT-X-STREAM-INF')) {
      expectVariant = true
      pendingInfo = `${attribute('BANDWIDTH', line) ?? ''}|${attribute('RESOLUTION', line) ?? ''}`
      out.push(line)
    } else if (line.startsWith('#EXTINF')) {
      expectSegment = true
      result.durations.push(durationOf(line))
      out.push(line)
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      result.isComplete = true
      out.push(line)
    } else if (/^#EXT-X-(BYTERANGE|PART|PRELOAD-HINT|I-FRAMES-ONLY|DEFINE)/.test(line)) {
      result.unsupported = line.slice(0, 24)
      return result
    } else if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF') || line.startsWith('#EXT-X-SESSION-KEY')) {
      // Trick-play playlists and session keys aren't needed to play.
      continue
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const uri = attribute('URI', line)
      if (uri !== null) {
        const url = resolve(uri, base)
        if (!url) { result.unsupported = 'bad address'; return result }
        const local = `r${renditions++}.m3u8`
        const type = attribute('TYPE', line)
        if (type === 'SUBTITLES' || type === 'CLOSED-CAPTIONS') result.subtitleRenditions.push(local)
        result.refs.push({ name: local, url, kind: 'playlist' })
        out.push(replacing('URI', line, local))
      } else {
        out.push(line)
      }
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const method = attribute('METHOD', line) ?? 'NONE'
      const uri = attribute('URI', line)
      const url = uri ? resolve(uri, base) : null
      if (method === 'NONE') {
        out.push(line)
      } else if (method === 'AES-128' && url && /^https?:/.test(url)) {
        const local = `${stem}-key${keys++}.key`
        result.refs.push({ name: local, url, kind: 'key' })
        out.push(replacing('URI', line, local))
      } else {
        result.unsupported = `encryption ${method}`
        return result
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const uri = attribute('URI', line)
      const url = uri ? resolve(uri, base) : null
      if (!url) { result.unsupported = 'bad init segment'; return result }
      if (attribute('BYTERANGE', line) !== null) { result.unsupported = 'init segment byte range'; return result }
      const local = `${stem}-map${maps++}.${fileExtension(url, 'mp4')}`
      result.refs.push({ name: local, url, kind: 'map' })
      out.push(replacing('URI', line, local))
    } else {
      out.push(line)
    }
  }
  result.text = out.join('\n') + '\n'
  return result
}

/**
 * The master with only one variant: what the viewer was watching, so the player doesn't pick a quality that was never
 * saved. Renditions (separate sound, subtitles) stay when `available` says they were saved.
 */
export function reduceMaster(text: string, keeping: string, available: (name: string) => boolean): string {
  const kept: string[] = []
  let pending: string | null = null
  let subtitleGroups = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      pending = line
    } else if (pending !== null && !line.startsWith('#') && line !== '') {
      if (line === keeping) kept.push(pending, line)
      pending = null
    } else if (line.startsWith('#EXT-X-MEDIA:') && attribute('URI', line) !== null && !available(attribute('URI', line)!)) {
      continue
    } else {
      if (line.startsWith('#EXT-X-MEDIA:') && attribute('TYPE', line) === 'SUBTITLES') subtitleGroups++
      kept.push(line)
    }
  }
  // A variant may not name a subtitle group that no longer has members.
  return (subtitleGroups === 0 ? kept.map(l => (l.startsWith('#EXT-X-STREAM-INF') ? removing('SUBTITLES', l) : l)) : kept).join('\n')
}

/** The index of the segment that holds `seconds`, from the segment lengths. */
export function segmentAt(seconds: number, durations: number[]): number {
  let total = 0
  for (let i = 0; i < durations.length; i++) {
    total += durations[i]
    if (seconds < total) return i
  }
  return Math.max(0, durations.length - 1)
}

export function contentTypeFor(name: string): string {
  switch (name.slice(name.lastIndexOf('.') + 1).toLowerCase()) {
    case 'm3u8': return 'application/vnd.apple.mpegurl'
    case 'ts': return 'video/mp2t'
    case 'm4s': case 'mp4': case 'm4v': return 'video/mp4'
    case 'm4a': case 'aac': return 'audio/aac'
    case 'vtt': case 'webvtt': return 'text/vtt'
    default: return 'application/octet-stream'
  }
}

/** HLS by its address: ".m3u8" anywhere, or VixSrc's /playlist/ links (which carry no extension). */
export function looksLikeHls(url: string, allowLocal = false): boolean {
  let u: URL
  try { u = new URL(url) } catch { return false }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  // The app's own local servers are never cached (tests pass allowLocal).
  if (!allowLocal && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return false
  if (url.toLowerCase().includes('.m3u8')) return true
  return u.hostname.toLowerCase().includes('vixsrc') && u.pathname.startsWith('/playlist')
}
