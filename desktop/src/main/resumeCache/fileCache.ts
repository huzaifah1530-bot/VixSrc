// The resume cache for whole files (Torrentio files, whichever player reads them; MP4 links from servers): a
// pass-through server between the player and the file. It forwards the player's byte-range requests, passes the bytes
// on, and writes them to disk as they go by. It never asks for anything the player didn't, with one exception: when a
// saved copy is playing and the real file has been found, it starts reading where the saved bytes end, which is what
// the player asks for next, so the stream is running by the time the saved part is used up.
//
// What is kept when the viewer leaves:
//   - what the player read while opening the file: the first 16 MB, and every small read (an index at the end of the
//     file, a header). Played again, the player opens the file the same way and reads the same bytes.
//   - one unbroken run of bytes from a little behind the viewer's position to where the download had got: what was
//     downloaded and not yet played.
// Played again, the player opens the same kind of local address; those bytes come from disk, so it starts at once.
// Anything else waits for the real file, and the request carries on from it without the player noticing.
// Pure Node (no Electron imports), so it can be tested.
import { randomBytes } from 'node:crypto'
import { appendFileSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { folderSize, type CacheEntry, type ResumeStore } from './store'

const MiB = 1024 * 1024
/** A piece on disk grows to this size, then the next one starts. Bytes are written as they arrive. */
const CHUNK = 256 * 1024
/** A request starting this close after a run's end carries on that run (a pause, a reconnect, the next block). */
const RUN_GAP = 2 * MiB
/** A run this big is playback, not a look at the header or index. */
const INDEX_MAX = 24 * MiB
/** Always kept: the start of the file (headers; an MP4's index when it comes first). */
const HEAD_KEEP = 16 * MiB
/** Whoever reads ahead asks for several pieces at once, so one can land before the piece in front of it. */
const OUT_OF_ORDER = 64 * MiB

export interface FileMeta {
  size: number
  type: string | null
  /** Torrentio: the file's release name, to pick the same file out of the list. */
  release: string
  /** What the player was given: mp4 / mkv / webm (played as it is) or hls (converted). */
  format: string | null
  /** Where the viewer left. */
  position: number
  /** How far (seconds) the saved bytes reach. */
  savedUntil: number
  /** Bytes per second of video over the saved part, for the speed check. */
  bps: number
  /** The first byte after the saved run: where the stream carries on. */
  runEnd: number
  /** Converted files: what the converter needs to start without reading the file again. */
  extra?: unknown
}

export interface FileStatus {
  savedFrom: number
  savedUntil: number
  /** The real file has been found and is the same file. */
  attached: boolean
  /** Seconds of video downloaded per second of waiting since the real file was found; null until measured. */
  rate: number | null
  failed: string | null
  /** The saved bytes reach the end of the file: nothing is left to download. */
  complete: boolean
}

interface Chunk { start: number; end: number; file: string; run: number }
/**
 * A stretch the player read from start to end. `first` and `latest` pair a progress report's buffered-to time with how
 * far the run had got then: two such pairs give the bitrate, so a time can be turned into a byte position.
 */
interface Run {
  start: number; end: number; reach: number; at: number; first: Mark | null; latest: Mark | null
  /**
   * Read by something other than the player (caption sync, the segment scanner, a subtitle track, a probe): never
   * the run that is kept, and never an index to keep. Its bytes stay only where they fall inside the player's run.
   */
  side: boolean
}
interface Mark { e: number; end: number }
interface Pull { start: number; cur: number; end: number; controller: AbortController }

/** Saved chunks: 'o' header or index (kept), 'c' the run that was being played. */
const SAVED_INDEX = -1
const SAVED_RUN = -2

export interface FileSessionOptions {
  store: ResumeStore
  key: string
  instant: boolean
  position: number
  origin?: string
  headers?: Record<string, string>
  release?: string
  format?: string | null
  userAgent: string
  log?: (message: string) => void
  fetchImpl?: typeof fetch
  /** The file is on the user's own tunnel: tell it what each request is for (`X-Vela-Purpose`). Never Real-Debrid. */
  tag?: boolean
}

/** What a request to the session is for, and whether it is the player's own read. */
export interface ServeOptions {
  /** Not the player: caption sync, the segment scanner, a subtitle track, a probe. */
  side?: boolean
  /** `X-Vela-Purpose` the reader sent, passed on to the tunnel. */
  purpose?: string
}

export function readFileMeta(folder: string): FileMeta | null {
  try { return JSON.parse(readFileSync(join(folder, 'file.json'), 'utf8')) as FileMeta } catch { return null }
}

/** The saved copy of `key`, when it reaches past `position`. */
export function canStartFileInstantly(store: ResumeStore, key: string, position: number): FileMeta | null {
  const entry = store.entry(key)
  if (!entry || entry.kind !== 'file') return null
  const meta = readFileMeta(store.folder(entry))
  if (!meta || meta.size <= 0 || meta.savedUntil < position + 2) return null
  return meta
}

export class FileCacheSession {
  readonly id = randomBytes(9).toString('base64url')
  readonly key: string
  readonly instant: boolean
  private store: ResumeStore
  private entry: CacheEntry
  private folder: string
  private origin: string | null
  private headers: Record<string, string>
  private userAgent: string
  private log: (message: string) => void
  private fetchImpl: typeof fetch
  release: string
  format: string | null
  /** Converted files: kept with the saved copy (the converter's plan and cuts). */
  extra: unknown = undefined
  /** See `FileSessionOptions.tag`. */
  tag: boolean
  private size = -1
  private type: string | null = null
  private chunks: Chunk[] = []
  private runs = new Map<number, Run>()
  private nextRun = 1
  /** The run the player is playing from. */
  private main: number | null = null
  private pulls = new Set<Pull>()
  private waiters = new Set<() => void>()
  private failure: string | null = null
  private closed = false
  private last = { t: 0, e: 0, fw: null as number | null }
  private noted = false
  /** Deleted from Settings while playing: it carries on playing, and saves nothing. */
  private forgotten = false
  /**
   * The byte the video itself is read up to, when something between it and this session reads further ahead (subtitle
   * reads through the app's download cache). Null: the reads here are the video's own.
   */
  private front: number | null = null
  private lastPrune = 0
  private saved: FileMeta | null = null
  private prefetch = { bytes: 0, firstAt: 0, lastAt: 0, done: false }
  lastPosition: number

  constructor(o: FileSessionOptions) {
    this.key = o.key
    this.instant = o.instant
    this.store = o.store
    this.origin = o.origin ?? null
    this.headers = o.headers ?? {}
    this.userAgent = o.userAgent
    this.log = o.log ?? (() => {})
    this.fetchImpl = o.fetchImpl ?? fetch
    this.release = o.release ?? ''
    this.format = o.format ?? null
    this.tag = o.tag ?? false
    this.lastPosition = o.position
    if (o.instant) {
      const entry = o.store.entry(o.key)
      this.saved = entry ? readFileMeta(o.store.folder(entry)) : null
      if (this.saved) {
        this.size = this.saved.size
        this.type = this.saved.type
        this.release = this.saved.release
        this.format = this.saved.format
        this.extra = this.saved.extra
      }
    } else if (o.store.entry(o.key)) {
      // A new stream: whatever was saved for this episode before is replaced.
      o.store.remove(o.key)
    }
    this.entry = o.store.open(o.key, 'file', o.position)
    this.folder = o.store.folder(this.entry)
    if (o.instant) this.loadChunks()
  }

  get hasOrigin() { return this.origin !== null }
  get failureReason() { return this.failure }
  get savedMeta() { return this.saved }

  // MARK: Chunks on disk

  private loadChunks() {
    let names: string[] = []
    try { names = readdirSync(this.folder) } catch { /* empty */ }
    for (const name of names) {
      const m = /^([co])(\d+)-(\d+)\.bin$/.exec(name)
      if (m) this.chunks.push({ start: Number(m[2]), end: Number(m[3]), file: name, run: m[1] === 'o' ? SAVED_INDEX : SAVED_RUN })
    }
    this.chunks.sort((a, b) => a.start - b.start)
  }

  private find(pos: number): Chunk | null {
    let lo = 0, hi = this.chunks.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const c = this.chunks[mid]
      if (pos < c.start) hi = mid - 1
      else if (pos >= c.end) lo = mid + 1
      else return c
    }
    return null
  }

  private nextStart(pos: number): number | null {
    for (const c of this.chunks) if (c.start > pos) return c.start
    return null
  }

  /**
   * Writes `data` (which starts at `start`) to disk at once, onto `into` when it carries on from it, else as a new
   * piece. Returns the piece written to, or null when the bytes are already there (another request got them first).
   */
  private append(into: Chunk | null, start: number, data: Buffer, run: number): Chunk | null {
    if (!data.length || this.closed) return into
    const next = this.nextStart(start)
    // Never over bytes already kept.
    if (next !== null && next < start + data.length) data = data.subarray(0, Math.max(0, next - start))
    if (!data.length || this.find(start)) return null
    if (into && into.end === start && into.end - into.start < CHUNK) {
      try { appendFileSync(join(this.folder, into.file), data) } catch { return null }
      into.end += data.length
    } else {
      const file = `n${start}.bin`
      try { writeFileSync(join(this.folder, file), data) } catch { return null }
      into = { start, end: start + data.length, file, run }
      const at = this.chunks.findIndex(c => c.start > start)
      if (at < 0) this.chunks.push(into)
      else this.chunks.splice(at, 0, into)
    }
    this.wake()
    return into
  }

  private read(c: Chunk): Buffer | null {
    try { return readFileSync(join(this.folder, c.file)) } catch { return null }
  }

  private drop(c: Chunk) {
    rmSync(join(this.folder, c.file), { force: true })
    this.chunks = this.chunks.filter(x => x !== c)
  }

  private wake() {
    const list = [...this.waiters]
    this.waiters.clear()
    for (const w of list) w()
  }

  private waitChange(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve() }
      const timer = setTimeout(done, ms)
      this.waiters.add(done)
    })
  }

  /** Waits for the real file. False if it doesn't come, or the player stops waiting (`gone`). */
  private async waitOrigin(gone: () => boolean = () => false, ms = 45_000): Promise<boolean> {
    const until = Date.now() + ms
    while (!this.origin && !this.closed && !this.failure && !gone() && Date.now() < until) await this.waitChange(500)
    return !!this.origin && !this.closed && !this.failure && !gone()
  }

  // MARK: Runs

  /**
   * The run a request for `from`..`to` belongs to: the one it carries on (also right after what an earlier request
   * asked for, for players that read in bounded pieces), or a new one.
   */
  private runFor(from: number, to: number, side = false): number {
    for (const [id, r] of this.runs) {
      if (r.side !== side) continue
      if (from >= r.start && from <= Math.max(r.end, r.reach) + RUN_GAP) { r.reach = Math.max(r.reach, to + 1); return id }
    }
    const id = this.nextRun++
    this.runs.set(id, { start: from, end: from, reach: to + 1, at: Date.now(), first: null, latest: null, side })
    return id
  }

  /** The player has been given bytes up to `upTo` from run `id`. */
  private delivered(id: number, upTo: number) {
    const r = this.runs.get(id)
    if (!r) return
    r.end = Math.max(r.end, upTo)
    r.at = Date.now()
    // The run the player plays from: the latest one that is more than a look at a header or index. Until there is
    // one, nothing is deleted.
    if (!r.side && r.end - r.start > INDEX_MAX) this.main = id
  }

  /** The run to keep: the one being played, else (a short watch) the biggest. */
  // (With `front` known, the run it lies in is the one being played, whatever else has been read since.)
  private playingRun(): Run | undefined {
    if (this.front !== null) {
      for (const r of this.runs.values()) if (!r.side && this.front >= r.start && this.front <= r.end + RUN_GAP && r.end - r.start > INDEX_MAX) return r
    }
    if (this.main !== null) return this.runs.get(this.main)
    let best: Run | undefined
    for (const r of this.runs.values()) if (!r.side && r.start >= HEAD_KEEP && (!best || r.end - r.start > best.end - best.start)) best = r
    return best
  }

  // MARK: Serving the player

  async serve(method: string, range: string | undefined, res: ServerResponse, opts: ServeOptions = {}) {
    if (this.closed || this.failure) { res.writeHead(502).end(); return }
    const side = opts.side ?? false
    const purpose = opts.purpose
    let start = 0
    let end = -1
    let suffix: number | null = null
    const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null
    if (m && m[1] !== '') { start = Number(m[1]); if (m[2] !== '') end = Number(m[2]) }
    else if (m && m[2] !== '') suffix = Number(m[2])
    let gone = false
    res.on('close', () => { gone = true; this.wake() })

    // A new stream doesn't know the file's size yet: the player's own request tells it.
    let opened: Response | null = null
    if (this.size < 0) {
      if (!(await this.waitOrigin(() => gone))) { if (!gone) res.writeHead(502).end(); return }
      if (suffix !== null) {
        const probe = await this.request(0, 0, purpose)
        probe?.body?.cancel().catch(() => {})
        if (this.size < 0) { res.writeHead(502).end(); return }
      } else {
        opened = await this.request(start, end >= 0 ? end : null, purpose)
        if (!opened) { res.writeHead(502).end(); return }
      }
    }
    if (suffix !== null) { start = Math.max(0, this.size - suffix); end = this.size - 1 }
    if (end < 0 || end >= this.size) end = this.size - 1
    if (start >= this.size || start > end) {
      opened?.body?.cancel().catch(() => {})
      res.writeHead(416, { 'Content-Range': `bytes */${this.size}` }).end()
      return
    }
    const head: Record<string, string | number> = {
      'Content-Type': this.type ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1
    }
    if (range) head['Content-Range'] = `bytes ${start}-${end}/${this.size}`
    res.writeHead(range ? 206 : 200, head)
    if (method === 'HEAD') { opened?.body?.cancel().catch(() => {}); res.end(); return }

    // An open-ended request says nothing about how far it will read; a bounded one does.
    const bounded = !!m && m[1] !== '' && m[2] !== ''
    const run = this.runFor(start, bounded ? end : start, side)
    let pos = start
    if (opened) pos = await this.pipe(opened, start, end, res, () => gone, run)
    while (pos <= end && !gone && !this.closed) {
      const c = this.find(pos)
      if (c) {
        const data = this.read(c)
        if (!data) { this.drop(c); continue }
        const slice = data.subarray(pos - c.start, Math.min(c.end, end + 1) - c.start)
        if (!(await write(res, slice))) break
        pos += slice.length
        this.delivered(run, pos)
        continue
      }
      // Another request is about to bring these bytes: wait for it rather than download them twice.
      // (Also bytes it has already received and not yet written down.)
      if ([...this.pulls].some(p => pos >= p.start && pos < p.end && pos - p.cur < 16 * MiB)) { await this.waitChange(2000); continue }
      if (!this.origin) {
        if (!(await this.waitOrigin(() => gone))) break
        // The file arrived: look again, since a download of these bytes may have started with it.
        continue
      }
      // The player has what it wanted and hung up: nothing more is fetched for it.
      if (this.failure || gone) break
      const next = this.nextStart(pos)
      const stop = Math.min(end, next === null ? this.size - 1 : next - 1)
      const claimed = this.claim(pos, stop)
      const r = await this.request(pos, stop, purpose)
      if (!r) { this.unclaim(claimed); break }
      const reached = await this.pipe(r, pos, stop, res, () => gone, run, claimed)
      if (reached <= pos) break
      pos = reached
    }
    if (pos <= end) res.destroy()
    else res.end()
  }

  /** Opens the real file at `from` (to `to`, or the end). Null if it can't be had. */
  private async request(from: number, to: number | null, purpose?: string): Promise<Response | null> {
    if (!this.origin) return null
    try {
      // Only the user's own tunnel is told what a request is for, never Real-Debrid or a server.
      const tagged: Record<string, string> = this.tag ? { 'X-Vela-Purpose': (purpose || 'quick resume').slice(0, 200) } : {}
      const r = await this.fetchImpl(this.origin, {
        headers: { 'User-Agent': this.userAgent, ...this.headers, ...tagged, Range: `bytes=${from}-${to ?? ''}`, 'Accept-Encoding': 'identity' },
        redirect: 'follow', signal: AbortSignal.timeout(30_000)
      })
      if (r.status !== 206) {
        r.body?.cancel().catch(() => {})
        if (r.status >= 400) this.log(`quick resume: the file answered ${r.status}`)
        else this.fail('the server ignores byte ranges')
        return null
      }
      const total = Number(/\/(\d+)\s*$/.exec(r.headers.get('content-range') ?? '')?.[1] ?? NaN)
      if (!Number.isFinite(total) || total <= 0) { r.body?.cancel().catch(() => {}); this.fail('the server didn’t say how big the file is'); return null }
      if (this.size < 0) this.size = total
      else if (total !== this.size) {
        r.body?.cancel().catch(() => {})
        this.fail(`the saved copy isn’t this file (${total} bytes, saved ${this.size})`)
        return null
      }
      this.type ??= r.headers.get('content-type')
      return r
    } catch {
      return null
    }
  }

  /**
   * Passes the response's bytes to the player (when there is one) and writes them to disk. Returns the next byte
   * position. Stops when the player goes away: what was downloaded until then is kept, nothing more is fetched.
   */
  /** Announces a download of `from`..`to` before it starts, so nobody else asks for the same bytes meanwhile. */
  private claim(from: number, to: number): Pull {
    const pull: Pull = { start: from, cur: from, end: to + 1, controller: new AbortController() }
    this.pulls.add(pull)
    return pull
  }

  private unclaim(pull: Pull) {
    this.pulls.delete(pull)
    this.wake()
  }

  private async pipe(r: Response, from: number, to: number, res: ServerResponse | null, gone: () => boolean, run: number, claimed?: Pull): Promise<number> {
    const pull = claimed ?? this.claim(from, to)
    const controller = pull.controller
    const reader = r.body!.getReader()
    controller.signal.addEventListener('abort', () => { reader.cancel().catch(() => {}) })
    let piece: Chunk | null = null
    let stored = true
    try {
      for (;;) {
        if (this.closed || (res && gone())) break
        const { done, value } = await reader.read()
        if (done || !value) break
        let buf = Buffer.from(value)
        if (pull.cur + buf.length > pull.end) buf = buf.subarray(0, pull.end - pull.cur)
        // On disk first: whatever happens next (the viewer leaves, the app quits), these bytes are kept.
        if (stored) { piece = this.append(piece, pull.cur, buf, run); stored = piece !== null }
        pull.cur += buf.length
        if (res) {
          if (!(await write(res, buf))) break
          this.delivered(run, pull.cur)
        } else {
          this.measure(buf.length)
          const r2 = this.runs.get(run)
          if (r2) r2.end = Math.max(r2.end, pull.cur)
          if (!stored) break
        }
        if (pull.cur >= pull.end) break
      }
    } catch { /* the connection dropped: what arrived is kept */ }
    reader.cancel().catch(() => {})
    if (!res) this.prefetch.done = true
    this.unclaim(pull)
    return pull.cur
  }

  private measure(bytes: number) {
    const now = Date.now()
    if (!this.prefetch.firstAt) this.prefetch.firstAt = now
    this.prefetch.bytes += bytes
    this.prefetch.lastAt = now
  }

  // MARK: The real file

  /** The real file, found while the saved copy plays. */
  attachOrigin(url: string, headers: Record<string, string>) {
    this.origin = url
    this.headers = headers
    this.wake()
    if (!this.instant || !this.saved) return
    this.log('quick resume: file found while the saved copy plays')
    // The stream carries on where the saved bytes end: it's what the player asks for next. This also measures
    // whether the connection can keep up.
    const from = this.saved.runEnd
    if (from <= 0 || from >= this.size) return
    const window = Math.max(32 * MiB, Math.round(60 * (this.saved.bps || MiB)))
    const next = this.nextStart(from)
    const to = Math.min(this.size - 1, from + window - 1, next === null ? Infinity : next - 1)
    const run = this.runFor(from, to)
    const claimed = this.claim(from, to)
    void (async () => {
      const r = await this.request(from, to, 'quick resume prefetch')
      if (r) await this.pipe(r, from, to, null, () => false, run, claimed)
      else this.unclaim(claimed)
    })()
  }

  status(): FileStatus {
    const s = this.saved
    const p = this.prefetch
    // Judged after a second of downloading, or 4 s of video (a fast connection gets there sooner), or the whole window.
    const seconds = Math.max(0.05, (p.lastAt - p.firstAt) / 1000)
    const enough = !!s && p.bytes >= Math.max(512 * 1024, 4 * s.bps) && (seconds >= 1 || p.done || p.bytes >= 4 * s.bps)
    const rate = s && s.bps > 0 && enough ? p.bytes / seconds / s.bps : null
    // The saved run reaches the end of the file, so `attachOrigin` fetches nothing and there's nothing to measure.
    const complete = !!s && this.size > 0 && s.runEnd >= this.size
    return { savedFrom: s?.position ?? 0, savedUntil: s?.savedUntil ?? 0, attached: !!this.origin && !this.failure, rate, failed: this.failure, complete }
  }

  private fail(reason: string) {
    if (this.failure) return
    this.failure = reason
    this.log(`quick resume: ${reason}`)
    for (const p of this.pulls) p.controller.abort()
    this.wake()
  }

  // MARK: Bytes held elsewhere

  /**
   * Bytes downloaded before this session (the app's download cache still has them, so they are never asked for
   * again): copied in, so the saved copy is whole. `index`: the file's header or index.
   */
  seed(size: number, start: number, data: Buffer, index: boolean) {
    if (this.closed || (this.size >= 0 && this.size !== size)) return
    this.size = size
    const run = index ? SAVED_INDEX : this.runFor(start, start + data.length - 1)
    if (this.append(null, start, data, run) && !index) this.delivered(run, start + data.length)
  }

  // MARK: Where the viewer is

  /**
   * `t`: the playhead; `e`: how far the player (or the converter) has the video; `fw`: bytes held ahead of the
   * playhead, when the player can say (mpv).
   */
  note(t: number, e: number, fw: number | null = null, front: number | null = null) {
    if (!Number.isFinite(t) || t < 0) return
    this.noted = true
    this.front = front
    this.last = { t, e: Math.max(Number.isFinite(e) ? e : t, t), fw }
    this.lastPosition = t
    const r = this.playingRun()
    if (r && r.end > r.start) {
      // `e` is where the video has got to, so it pairs with the video's own byte, not with what others read ahead.
      const mark = { e: this.last.e, end: front !== null && front > r.start && front < r.end ? front : r.end }
      // A report that went backwards (a seek inside the run) starts the reckoning again.
      if (!r.first || mark.e < r.first.e || mark.end < r.first.end) r.first = mark
      r.latest = mark
    }
    if (this.main !== null && Date.now() - this.lastPrune > 10_000) { this.lastPrune = Date.now(); this.prune(t, OUT_OF_ORDER) }
  }

  /** The first byte to keep for playing from `t`: a little behind it, never before the run's start. */
  private keepFrom(t: number): number | null {
    const r = this.playingRun()
    if (!r) return null
    const bps = runBps(r)
    // Pieces that arrived out of order count as separate runs, but on disk they are one stretch: never cut at where
    // this run began. (What was at its start may be gone already: then from the first byte still here.)
    const low = this.stretchStart(this.find(r.start) ? r.start : this.nextStart(r.start) ?? r.start)
    // Back far enough for the keyframe a seek to `t` lands on.
    const margin = Math.max(24 * MiB, 30 * bps)
    if (this.last.fw !== null) return Math.max(low, Math.floor(r.end - this.last.fw - margin))
    // The latest report says the bytes up to `latest.end` reach `latest.e`; `t` is that many seconds before.
    if (bps > 0 && r.latest) return Math.max(low, Math.floor(r.latest.end - (r.latest.e - t) * bps - margin))
    // Not enough reports to tell: keep the whole stretch.
    return low
  }

  /** The unbroken stretch of saved bytes that reaches `to`: its start. */
  private stretchStart(to: number): number {
    let start = to
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const c = this.chunks[i]
      if (c.start >= start) continue
      if (c.end < start) break
      start = c.start
    }
    return start
  }

  /** The unbroken stretch of saved bytes from `from` on: its end. */
  private stretchEnd(from: number): number {
    let end = -1
    for (const c of this.chunks) {
      if (c.end <= from) continue
      if (end < 0) { if (c.start > from) break; end = c.end; continue }
      if (c.start > end) break
      end = Math.max(end, c.end)
    }
    return end
  }

  /** Header or index bytes: the start of the file, or a small read that isn't the run being played. */
  private isIndex(c: Chunk): boolean {
    if (c.start < HEAD_KEEP || c.run === SAVED_INDEX) return true
    if (c.run === SAVED_RUN) return false
    const r = this.runs.get(c.run)
    if (r?.side) return false
    return !!r && r !== this.playingRun() && r.end - r.start <= INDEX_MAX
  }

  /** Deletes what the viewer has passed, and runs nobody is playing from (old seeks). */
  private prune(t: number, ahead = 0) {
    const from = this.keepFrom(t)
    if (from === null) return
    const end = this.stretchEnd(from)
    for (const c of [...this.chunks]) {
      if (this.isIndex(c)) continue
      if (end > 0 && c.end > from && c.start < end + ahead) continue
      // Still being written to by a request: leave it.
      if ([...this.pulls].some(p => c.end >= p.start && c.start <= p.cur)) continue
      this.drop(c)
    }
  }

  // MARK: Leaving

  forget() { this.forgotten = true }

  finish(position: number, duration: number) {
    if (this.closed) return
    this.closed = true
    for (const p of this.pulls) p.controller.abort()
    this.wake()
    if (this.forgotten) return
    // Started from the saved copy and left before anything played (the list failed, another file was picked):
    // what was saved is still good.
    if (this.instant && !this.noted && !this.failure) return
    if (duration > 0 && position >= duration * 0.95) { this.store.remove(this.key); this.log('quick resume: finished, nothing kept'); return }
    if (this.size <= 0 || this.failure) { this.store.remove(this.key); return }
    this.pulls.clear()
    this.prune(position)
    const from = this.keepFrom(position)
    const runEnd = from === null ? -1 : this.stretchEnd(from)
    const savedUntil = this.last.e
    if (runEnd < 0 || savedUntil < position + 2) {
      this.store.remove(this.key)
      this.log('quick resume: nothing buffered ahead, nothing kept')
      return
    }
    // Mark what each piece is, for next time.
    for (const c of this.chunks) {
      const kind = this.isIndex(c) && !(c.end > from! && c.start < runEnd) ? 'o' : 'c'
      const name = `${kind}${c.start}-${c.end}.bin`
      if (name !== c.file) { try { renameSync(join(this.folder, c.file), join(this.folder, name)); c.file = name } catch { /* left as it is */ } }
    }
    const r = this.playingRun()
    const bps = (r && runBps(r)) || (this.saved?.bps ?? 0)
    const meta: FileMeta = { size: this.size, type: this.type, release: this.release, format: this.format, position, savedUntil, bps, runEnd, ...(this.extra !== undefined ? { extra: this.extra } : {}) }
    try { writeFileSync(join(this.folder, 'file.json'), JSON.stringify(meta)) } catch { this.store.remove(this.key); return }
    this.entry = { ...this.entry, position, lastUsed: Date.now(), bytes: folderSize(this.folder) }
    this.store.update(this.entry)
    this.store.trimToSize(this.key)
    this.log(`quick resume: kept ${(this.entry.bytes / MiB).toFixed(1)} MB of the file, ${Math.round(savedUntil - position)} s ahead of ${Math.round(position)} s`)
  }

  discard() {
    this.closed = true
    for (const p of this.pulls) p.controller.abort()
    this.wake()
    this.store.remove(this.key)
  }

  /** For tests: what is on disk. */
  get savedRanges(): [number, number][] { return this.chunks.map(c => [c.start, c.end]) }
}

/** Bytes per second of video in a run, from two progress reports at least 5 s of video apart; 0 when not known. */
function runBps(r: Run): number {
  if (!r.first || !r.latest || r.latest.e - r.first.e < 5 || r.latest.end <= r.first.end) return 0
  return (r.latest.end - r.first.end) / (r.latest.e - r.first.e)
}

/** Writes to the player, waiting when it is full. False once it has gone away. */
function write(res: ServerResponse, data: Buffer): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false)
  if (res.write(data)) return Promise.resolve(true)
  return new Promise(resolve => {
    const done = (ok: boolean) => { res.off('drain', onDrain); res.off('close', onClose); resolve(ok) }
    const onDrain = () => done(true)
    const onClose = () => done(false)
    res.once('drain', onDrain)
    res.once('close', onClose)
  })
}
