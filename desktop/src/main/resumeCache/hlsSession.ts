// One HLS stream playing through the local resume-cache server, so what the player buffers is kept on disk (port of
// iOS Services/Cache/HLSCacheSession.swift).
//
// The player is pointed at http://127.0.0.1:<port>/<secret>/<id>/m.m3u8. Every playlist and segment it asks for is
// fetched from the host (with the headers the stream needs), written to the entry's folder, and handed over. When the
// same episode is played again the files are served from disk and the host is only asked for what isn't there. In
// *instant* mode that happens before the host has even been found: the stream's address arrives later (`attachOrigin`)
// and playback carries on without a restart.
//
// Only complete (VOD) HLS is handled. Anything else (live, byte ranges, encryption other than AES-128) makes the
// session fail, and the player plays the stream directly instead.
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  contentTypeFor, MASTER_NAME, ownerOf, parsePlaylist, reduceMaster, segmentAt, stemOf, type ParsedPlaylist
} from '../../shared/resumeHls'
import { folderSize, type CacheEntry, type ResumeStore } from './store'

export interface Manifest {
  /** The playlist the player starts from. */
  master: string
  /** File name → Content-Type the host sent (some hosts disguise segments, so the extension isn't enough). */
  types: Record<string, string>
  /** Media playlist name → length of each of its segments in seconds. */
  durations: Record<string, number[]>
  /** The media playlist the player last took segments from ("v1.m3u8"): the quality the viewer was watching. */
  played: string | null
  /** Each variant's bandwidth and size when saved ("5000000|1920x1080"). */
  variantInfo: Record<string, string>
  /**
   * Which source the segments came from (server, source name, Sub/Dub, quality; see the player's `sourceIdentity`).
   * Segments are stored by position, so another source's would play as if they were this one's. Not the address:
   * tokens change on every resolve, and a reload must still reuse what was saved.
   */
  source?: string
}

export const emptyManifest = (): Manifest => ({ master: MASTER_NAME, types: {}, durations: {}, played: null, variantInfo: {} })

export function readManifest(folder: string): Manifest | null {
  try { return { ...emptyManifest(), ...(JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')) as Partial<Manifest>) } } catch { return null }
}

export interface Fetched { data: Buffer; type: string }

export interface SessionOptions {
  store: ResumeStore
  key: string
  instant: boolean
  position: number
  origin?: string
  headers?: Record<string, string>
  userAgent: string
  log?: (message: string) => void
  fetchImpl?: typeof fetch
  /** The source being played (see `Manifest.source`). A new session for another source drops what was saved. */
  source?: string
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export class HlsCacheSession {
  readonly id = randomBytes(9).toString('base64url')
  readonly key: string
  /** Started from what was saved, before the stream's address was known. */
  readonly instant: boolean

  private store: ResumeStore
  private entry: CacheEntry
  private manifest: Manifest
  private folder: string
  private origin: string | null
  private headers: Record<string, string>
  private userAgent: string
  private log: (message: string) => void
  private fetchImpl: typeof fetch
  /** Name → the host's address for it, learned from the host's playlists in this session. */
  private urls = new Map<string, string>()
  private learned = new Set<string>()
  private inflight = new Map<string, Promise<Fetched | null>>()
  /** Playlist stem ("v0") → segment number → file name, for pruning. */
  private segmentFiles = new Map<string, Map<number, string>>()
  /** Playlist stems ("r1") that carry subtitles: served, never written to disk. */
  private subtitleStems = new Set<string>()
  private failure: string | null = null
  private closed = false
  /** Deleted from Settings while playing: it carries on playing, and saves nothing. */
  private forgotten = false
  private lastPrune = 0
  private lastCheckpoint = 0
  /** Where the viewer last said they were (for saving when the app quits). */
  lastPosition: number
  private fromCache = 0
  private fromHost = 0
  private misses = 0

  constructor(o: SessionOptions) {
    this.key = o.key
    this.instant = o.instant
    this.store = o.store
    this.origin = o.origin ?? null
    this.headers = o.headers ?? {}
    this.userAgent = o.userAgent
    this.log = o.log ?? (() => {})
    this.fetchImpl = o.fetchImpl ?? fetch
    this.lastPosition = o.position
    this.entry = o.store.open(o.key, 'hls', o.position)
    this.folder = o.store.folder(this.entry)
    this.manifest = readManifest(this.folder) ?? emptyManifest()
    this.scanFolder()
    if (o.instant) this.savedSpan = this.computeSavedSpan(o.position)
    else if (o.source) {
      // Another source's segments (another server, Sub instead of Dub, another quality) aren't this one's. A copy saved
      // before sources were recorded can't be told apart, so it goes too.
      if (this.manifest.source !== o.source && this.segmentFiles.size > 0) this.stale('another source')
      this.manifest.source = o.source
      this.writeManifest()
    }
  }

  /** The source the saved segments came from, when known. */
  get savedSource() { return this.manifest.source ?? null }

  get hasOrigin() { return this.origin !== null }
  get failureReason() { return this.failure }
  get isClosed() { return this.closed }
  get stats() { return { fromCache: this.fromCache, fromHost: this.fromHost } }

  /** Where the saved part began and ends (seconds), for the speed warning. Set for instant sessions. */
  private savedSpan: { from: number; until: number; bps: number } | null = null
  /** `done`: every segment it meant to fetch arrived. `complete`: the saved segments reach the end, nothing to fetch. */
  private prefetch = { bytes: 0, firstAt: 0, lastAt: 0, done: false, complete: false }

  /** The saved segments of the quality being watched, unbroken from `position`: where they end, and their bitrate. */
  private computeSavedSpan(position: number) {
    const played = this.manifest.played
    const lengths = played ? this.manifest.durations[played] : undefined
    if (!played || !lengths?.length) return null
    const files = this.segmentFiles.get(stemOf(played))
    if (!files) return null
    const first = segmentAt(position, lengths)
    const segStart = lengths.slice(0, first).reduce((a, b) => a + b, 0)
    let n = first
    let until = segStart
    let bytes = 0
    while (n < lengths.length && files.has(n)) {
      try { bytes += statSync(join(this.folder, files.get(n)!)).size } catch { break }
      until += lengths[n]
      n++
    }
    return until > position ? { from: position, until, bps: bytes / Math.max(1, until - segStart), next: n } : null
  }

  /** What the speed warning needs (same shape as a file session's). */
  status() {
    const s = this.savedSpan
    const p = this.prefetch
    const seconds = Math.max(0.05, (p.lastAt - p.firstAt) / 1000)
    // A fast connection can fetch the whole prefetch in under half a second: that counts as measured.
    const measured = p.bytes >= 256 * 1024 && (seconds >= 0.5 || p.done)
    const rate = s && s.bps > 0 && measured ? p.bytes / seconds / s.bps : null
    return { savedFrom: s?.from ?? 0, savedUntil: s?.until ?? 0, attached: this.origin !== null && !this.failure, rate, failed: this.failure, complete: p.complete }
  }

  /** The next few segments after the saved ones: what the player asks for next, so the stream is going when it does. */
  private async prefetchAfterSaved() {
    const played = this.manifest.played
    const span = this.computeSavedSpan(this.lastPosition)
    if (!played || !span) return
    const lengths = this.manifest.durations[played]
    // The saved segments reach the end of the stream: nothing is left to fetch, so there's nothing to warn about.
    if (span.next >= lengths.length) { this.prefetch.complete = true; return }
    const stem = stemOf(played)
    let seconds = 0
    let n = span.next
    for (; n < lengths.length && seconds < 30 && !this.closed && !this.failure; n++) {
      const name = [...this.urls.keys()].find(k => k.startsWith(`${stem}-s${n}.`))
      if (!name) break
      const started = Date.now()
      const got = await this.resource(name)
      if (!got) break
      if (!this.prefetch.firstAt) this.prefetch.firstAt = started
      this.prefetch.bytes += got.data.length
      this.prefetch.lastAt = Date.now()
      seconds += lengths[n]
    }
    this.prefetch.done = seconds >= 30 || n >= lengths.length
  }

  /** The stream's real address, found while it was already playing from the saved copy. */
  attachOrigin(url: string, headers: Record<string, string>, source?: string) {
    this.origin = url
    this.headers = headers
    this.log(`quick resume: stream found (${safeHost(url)}) while playing from the saved copy`)
    if (!this.instant) return
    // The player picks the saved source when it's listed; if another one was attached anyway, its segments differ.
    if (source && this.manifest.source && source !== this.manifest.source) { this.stale('another source'); return }
    // Read the host's playlists now, so a stream that isn't the saved one shows up at once, not at the first miss.
    void (async () => {
      if (!(await this.learn(MASTER_NAME))) return
      const played = this.manifest.played
      if (played && played !== MASTER_NAME && !(await this.learn(played))) return
      // The stream carries on where the saved segments end; this also measures whether it can keep up.
      await this.prefetchAfterSaved()
    })()
  }

  // MARK: Serving

  /** A playlist or file by its local name; null when it can't be had (the server answers 502). */
  async resource(name: string): Promise<Fetched | null> {
    if (this.failure || this.closed) return null
    const hit = this.cachedCopy(name)
    if (hit) { this.fromCache++; return hit }
    let task = this.inflight.get(name)
    if (!task) {
      task = this.produce(name).finally(() => this.inflight.delete(name))
      this.inflight.set(name, task)
    }
    const result = await task
    if (result) this.fromHost++
    else if (++this.misses <= 6 && !this.closed) this.log(`quick resume: couldn’t get ${name}`)
    return result
  }

  private cachedCopy(name: string): Fetched | null {
    const isPlaylist = name.endsWith('.m3u8')
    // A stream being played from the host reads its playlists fresh; only an instant start trusts the saved ones.
    if (isPlaylist && !this.instant) return null
    let data: Buffer
    try { data = readFileSync(join(this.folder, name)) } catch { return null }
    let body = data
    const played = this.manifest.played
    if (name === this.manifest.master && this.instant && played) {
      const text = data.toString('utf8')
      // A master that is really a media playlist has no variants to choose from.
      if (text.includes('#EXT-X-STREAM-INF')) {
        body = Buffer.from(reduceMaster(text, played, n => existsSync(join(this.folder, n))), 'utf8')
      }
    }
    return { data: body, type: this.manifest.types[name] ?? contentTypeFor(name) }
  }

  private produce(name: string): Promise<Fetched | null> {
    return name.endsWith('.m3u8') ? this.producePlaylist(name) : this.produceFile(name)
  }

  private async producePlaylist(name: string): Promise<Fetched | null> {
    const parsed = await this.fetchAndParse(name)
    if (!parsed) return null
    const type = contentTypeFor(name)
    const data = Buffer.from(parsed.text, 'utf8')
    if (this.isSubtitle(name)) return { data, type }
    try { writeFileSync(join(this.folder, name), data) } catch { /* served anyway */ }
    this.manifest.types[name] = type
    this.writeManifest()
    return { data, type }
  }

  private async produceFile(name: string): Promise<Fetched | null> {
    const url = await this.address(name)
    const got = url ? await this.download(url) : null
    if (!got) return null
    const type = got.type ?? contentTypeFor(name)
    if (this.isSubtitle(name)) return { data: got.data, type }
    try { writeFileSync(join(this.folder, name), got.data) } catch { /* served anyway */ }
    this.manifest.types[name] = type
    this.noteFile(name)
    // The quality being watched: the playlist the player took a segment from last (not the sound or subtitles).
    const owner = ownerOf(name)
    if (name.includes('-s') && (owner.startsWith('v') || owner === this.manifest.master)) this.manifest.played = owner
    return { data: got.data, type }
  }

  // MARK: Learning the host's playlists

  /** Reads the host's version of `name` and remembers where each file in it lives. */
  private async learn(name: string): Promise<boolean> {
    if (this.learned.has(name)) return true
    return (await this.fetchAndParse(name)) !== null
  }

  private async fetchAndParse(name: string): Promise<ParsedPlaylist | null> {
    const url = await this.address(name)
    const got = url ? await this.download(url) : null
    if (!url || !got) return null
    const parsed = parsePlaylist(got.data.toString('utf8'), url, name)
    if (parsed.unsupported) { this.fail(`this stream can’t be cached (${parsed.unsupported})`); return null }
    if (!parsed.isMaster && !parsed.isComplete) { this.fail('this stream is live'); return null }
    for (const ref of parsed.refs) this.urls.set(ref.name, ref.url)
    for (const r of parsed.subtitleRenditions) this.subtitleStems.add(stemOf(r))
    this.learned.add(name)
    if (parsed.isMaster) this.checkVariants(parsed.variantInfo)
    else this.checkShape(name, parsed.durations)
    return this.failure === null ? parsed : null
  }

  /** The host's address for a local name, reading the playlist that lists it when needed. */
  private async address(name: string): Promise<string | null> {
    if (name === this.manifest.master) return this.waitForOrigin()
    const known = this.urls.get(name)
    if (known) return known
    const parent = ownerOf(name)
    if (parent === name || !(await this.learn(parent))) return null
    return this.urls.get(name) ?? null
  }

  private async waitForOrigin(): Promise<string | null> {
    for (let i = 0; i < 250; i++) {
      if (this.origin) return this.origin
      if (this.closed || this.failure) return null
      await sleep(100)
    }
    this.fail('the stream’s address never arrived')
    return null
  }

  /** Whether the variant that was saved is still what the host calls that variant. */
  private checkVariants(now: Record<string, string>) {
    const saved = this.manifest.variantInfo
    const played = this.manifest.played
    const was = played ? saved[played] : undefined
    const same = Object.keys(saved).length === 0 || was === undefined || now[played!] === was
    this.manifest.variantInfo = now
    if (!same) this.stale(`quality ${played} changed`)
  }

  /** Whether a media playlist has the same shape as the saved one. If not, the saved files are another encode. */
  private checkShape(name: string, durations: number[]) {
    const old = this.manifest.durations[name]
    this.manifest.durations[name] = durations
    if (!old || old.length === 0) return
    const sum = (a: number[]) => a.reduce((x, y) => x + y, 0)
    if (old.length !== durations.length || Math.abs(sum(old) - sum(durations)) >= 2) this.stale(`${name} has a different length`)
  }

  /**
   * What was saved isn't this stream. Its files go; an instant start (which already handed the player the saved
   * playlists) can't carry on and fails so the player starts the stream directly.
   */
  private stale(reason: string) {
    this.log(`quick resume: the saved copy isn’t this stream (${reason}); dropping it`)
    // Segments, keys and init segments; the playlists are read fresh and replaced as they are fetched.
    try {
      for (const file of readdirSync(this.folder)) {
        if (file !== 'manifest.json' && !file.endsWith('.m3u8')) rmSync(join(this.folder, file), { force: true })
      }
    } catch { /* nothing to remove */ }
    this.segmentFiles.clear()
    this.manifest.types = {}
    this.manifest.played = null
    if (this.instant) this.fail('the saved copy isn’t this stream')
  }

  private fail(reason: string) {
    if (this.failure) return
    this.failure = reason
    this.log(`quick resume: ${reason}`)
  }

  // MARK: Downloading

  private async download(url: string): Promise<{ data: Buffer; type: string | null } | null> {
    // The player always sent a browser User-Agent; hosts that refuse unknown clients would answer 403 to a default one.
    const headers = { 'User-Agent': this.userAgent, ...this.headers }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.closed) return null
      try {
        const res = await this.fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(30_000) })
        if (res.ok) return { data: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') }
        // Not found, forbidden, expired: asking again won't change it.
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          this.log(`quick resume: host answered ${res.status} for ${url.split('/').pop()?.split('?')[0] ?? 'a file'}`)
          return null
        }
        await res.body?.cancel().catch(() => {})
      } catch {
        if (this.closed) return null
      }
      await sleep(400 * (attempt + 1))
    }
    return null
  }

  // MARK: Disk

  private scanFolder() {
    try { for (const file of readdirSync(this.folder)) this.noteFile(file) } catch { /* new folder */ }
  }

  /** Records a segment file ("v0-s12.ts") under its playlist. */
  private noteFile(file: string) {
    const m = /^([^-]+)-s(\d+)\./.exec(file)
    if (!m) return
    let list = this.segmentFiles.get(m[1])
    if (!list) this.segmentFiles.set(m[1], (list = new Map()))
    list.set(Number(m[2]), file)
  }

  private isSubtitle(name: string) {
    return this.subtitleStems.has(name.split(/[-.]/)[0])
  }

  private writeManifest() {
    try { writeFileSync(join(this.folder, 'manifest.json'), JSON.stringify(this.manifest)) } catch { /* not worth failing for */ }
  }

  /** Deletes the segments the viewer has watched past (`keepBehind` segments before the playhead are kept). */
  private prune(before: number, keepBehind: number) {
    for (const [stem, list] of this.segmentFiles) {
      const lengths = this.manifest.durations[stem + '.m3u8']
      if (!lengths || lengths.length === 0) continue
      const first = Math.max(0, segmentAt(before, lengths) - keepBehind)
      for (const [number, file] of [...list]) {
        if (number < first) { rmSync(join(this.folder, file), { force: true }); list.delete(number) }
      }
    }
  }

  // MARK: Playback progress

  /** Called as the video plays: segments well behind the playhead are deleted so the cache stays small. */
  noteTime(seconds: number) {
    this.lastPosition = seconds
    if (this.closed || seconds <= 0 || Date.now() - this.lastPrune < 8000) return
    this.lastPrune = Date.now()
    this.prune(seconds, 3)
  }

  /** Saves where the viewer is, in case the app is killed before it can close the session. */
  forget() { this.forgotten = true }

  checkpoint(position: number, force = false) {
    if (this.closed || this.forgotten || (!force && Date.now() - this.lastCheckpoint < 15_000)) return
    this.lastCheckpoint = Date.now()
    this.entry = { ...this.entry, position, lastUsed: Date.now() }
    this.store.update(this.entry)
    this.writeManifest()
  }

  /** The viewer left. Whatever is behind them goes; what is ahead stays for next time. */
  finish(position: number, duration: number) {
    if (this.closed) return
    this.closed = true
    if (this.forgotten) return
    // Played to the end: nothing to resume.
    if (duration > 0 && position >= duration * 0.95) { this.store.remove(this.key); this.log('quick resume: finished, nothing kept'); return }
    if (position > 0) this.prune(position, 0)
    const played = this.manifest.played
    const lengths = played ? this.manifest.durations[played] : undefined
    if (!played || !lengths || lengths.length === 0) { this.store.remove(this.key); return }
    const first = segmentAt(Math.max(0, position), lengths)
    const files = this.segmentFiles.get(stemOf(played))
    const ahead = files ? [...files.keys()].filter(n => n >= first).length : 0
    if (ahead === 0) { this.store.remove(this.key); this.log('quick resume: nothing buffered ahead, nothing kept'); return }
    this.writeManifest()
    this.entry = { ...this.entry, position, lastUsed: Date.now(), bytes: folderSize(this.folder) }
    this.store.update(this.entry)
    this.store.trimToSize(this.key)
    this.log(`quick resume: kept ${ahead} segments (${(this.entry.bytes / 1048576).toFixed(1)} MB) from ${Math.round(position)} s; ${this.fromCache} from the saved copy, ${this.fromHost} from the host`)
  }

  /** The saved copy is no good (it failed to play): delete it. */
  discard() {
    this.closed = true
    this.store.remove(this.key)
  }
}

/**
 * The saved copy of `key`, when it can start playing at `position` without the network. Checked before a session is
 * made so a copy that can't start where the viewer is never takes over.
 */
export function canStartInstantly(store: ResumeStore, key: string, position: number): boolean {
  const entry = store.entry(key)
  if (!entry || entry.kind !== 'hls') return false
  const folder = store.folder(entry)
  const manifest = readManifest(folder)
  const played = manifest?.played
  if (!manifest || !played || !(manifest.durations[played]?.length > 0)) return false
  if (!existsSync(join(folder, manifest.master)) || !existsSync(join(folder, played))) return false
  let files: string[]
  try { files = readdirSync(folder) } catch { return false }
  // The segment the viewer is in, for the picture and for any separate sound.
  const stems = [stemOf(played), ...Object.keys(manifest.durations).filter(n => n.startsWith('r')).map(stemOf)]
  for (const stem of stems) {
    const list = manifest.durations[stem + '.m3u8']
    if (!list || list.length === 0) return false
    const wanted = `${stem}-s${segmentAt(position, list)}.`
    if (!files.some(f => f.startsWith(wanted))) return false
  }
  return true
}

function safeHost(url: string) { try { return new URL(url).host } catch { return '?' } }
