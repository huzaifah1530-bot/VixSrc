// Local HLS stream for files Chromium can't play as they are (Dolby / DTS
// audio, or the wanted audio track isn't the first). FFmpeg reads the file
// from the local file cache (fileCache.ts), copies the video untouched,
// converts only the audio to AAC, and writes MPEG-TS segments that hls.js
// plays from http://127.0.0.1.
//
// The playlist covers the whole file from the start (cut on the file's own
// keyframes, see keyframes.ts), so the seek bar and duration are right.
// Segments are made on request: a seek or resume far from what's ready starts
// a new FFmpeg run at that keyframe, which takes about a second. Each run
// makes a minute and a half of media (20–70× faster than real time) and
// stops, and the next one starts before playback gets there.
//
// The same run also writes out the file's text subtitle tracks as WebVTT:
// subtitle lines sit in the same clusters as the picture and sound, so they
// cost nothing extra to collect while the run reads them (as on iOS). Files
// Chromium plays directly have no runs; their subtitles are read in short
// stretches just ahead of the viewer, from the same cache Chromium reads.
import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, unlink } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DESKTOP_UA } from '../http'
import { lastCueStart, mergeCueBlocks, vttFile } from './cues'
import { ffmpegBin, ffmpegDir, type PlaybackPlan, type ProbeStream } from './ffmpeg'
import { keyframeTimes } from './keyframes'
import { mediaLog } from './log'
import { stopSyncExcept, type PlayView } from '../subtitles/sync'

/** Segments are at least this long, cut on the next keyframe. */
const TARGET_SEGMENT = 4
/** Without a keyframe index: fixed-length segments (FFmpeg starts on the keyframe before). */
const FALLBACK_SEGMENT = 6
/** Media one FFmpeg run makes before it stops. Opening the file again costs nothing (the cache has its header). */
const JOB_SECONDS = 90
/** Kept ready in front of the latest request. With the player's 45 s buffer: at most about 150–200 s ahead. */
const AHEAD_SECONDS = 60
/** A run this close to a wanted segment is waited for rather than replaced. */
const WAIT_AHEAD_SECONDS = 45
/** Segments further than this behind every recent request are deleted. */
const KEEP_BEHIND_SECONDS = 180
/** The player and the auto-caption reader can each need a run, plus one starting ahead. */
const MAX_JOBS = 3
const SEGMENT_TIMEOUT_MS = 45_000
/** A session nobody has asked anything of for this long stops its runs (it keeps its segments and can start again)… */
const IDLE_MS = 5 * 60_000
/** …and is dropped after this long. The player closing drops it at once (`closeRemux`); this is only a backstop. Dropping
 *  it sooner broke a long pause: every later request got a 404, and the player couldn't carry on. */
const FORGET_MS = 6 * 60 * 60_000
/** Text subtitle tracks read out of a file (English first). */
const MAX_SUBTITLE_TRACKS = 12

interface Segment { start: number; end: number }

function buildSegments(duration: number, keyframes: number[] | null): Segment[] {
  const cuts = [0]
  if (keyframes) {
    for (const k of keyframes) if (k - cuts[cuts.length - 1] >= TARGET_SEGMENT && duration - k > 1) cuts.push(k)
  } else {
    for (let t = FALLBACK_SEGMENT; t < duration - 1; t += FALLBACK_SEGMENT) cuts.push(t)
  }
  return cuts.map((start, i) => ({ start, end: cuts[i + 1] ?? duration }))
}

const ENGLISH = (s: ProbeStream) => /^(en|eng)$/i.test(s.tags?.language ?? '')

/** The text subtitle tracks Vela offers for a file, English first. */
export function subtitleTracks(plan: PlaybackPlan): ProbeStream[] {
  return [...plan.subtitles].sort((a, b) => Number(ENGLISH(b)) - Number(ENGLISH(a))).slice(0, MAX_SUBTITLE_TRACKS)
}

type StopReason = 'range-done' | 'caught-up' | 'evicted' | 'idle' | 'disposed'

class Job {
  readonly id: number
  /** Next segment this run will finish. */
  next: number
  running = true
  lastUsed = Date.now()
  /** WebVTT output per subtitle stream index. */
  readonly subtitleFiles = new Map<number, string>()
  private proc: ChildProcess
  private stderr = ''
  private stopReason: StopReason | null = null
  private readonly began = Date.now()

  constructor(private session: RemuxSession, readonly start: number, readonly end: number, id: number) {
    this.id = id
    this.next = start
    const s = session.segments
    const at = s[start].start
    const stopAt = end < s.length ? s[end].start : null
    // Split points: every segment start after the first, through `end` so the
    // last wanted segment completes when the next one begins. FFmpeg counts
    // them from where this run starts, not from the start of the file.
    const times = s.slice(start + 1, Math.min(end + 1, s.length)).map(x => (x.start - at).toFixed(3))
    const plan = session.plan
    const audio = plan.audio
    const channels = Math.min(audio?.channels ?? 2, 6)
    const to = stopAt !== null ? ['-to', (stopAt + 2).toFixed(3)] : []
    // Each text subtitle track goes to its own WebVTT file from the same read.
    const subtitles = session.subtitleStreams.flatMap(index => {
      const file = join(session.dir, `j${id}_s${index}.vtt`)
      this.subtitleFiles.set(index, file)
      return ['-map', `0:${index}`, '-c:s', 'webvtt', ...to, '-flush_packets', '1', '-f', 'webvtt', file]
    })
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-user_agent', DESKTOP_UA, '-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5',
      // A read that gets nothing for 30 s is given up and reconnected, never waited on forever.
      '-rw_timeout', '30000000',
      // Seek to the keyframe this segment starts on. FFmpeg aims 0.13 s
      // before -ss for B-frame video (its DTS heuristic), so aim 0.2 s past
      // the keyframe; any less lands on the keyframe before, and the whole
      // timeline (and subtitles) end up one keyframe gap early.
      ...(at > 0 ? ['-noaccurate_seek', '-ss', (at + 0.2).toFixed(3)] : []),
      '-i', session.url,
      '-copyts', '-avoid_negative_ts', 'disabled',
      ...to,
      '-map', `0:${plan.video.index}`, ...(audio ? ['-map', `0:${audio.index}`] : []),
      '-map_metadata', '-1', '-map_chapters', '-1',
      '-c:v', 'copy',
      ...(audio ? (plan.convertAudio
        ? ['-c:a', 'aac', '-ac', String(channels > 2 ? 6 : 2), '-b:a', channels > 2 ? '384k' : '192k']
        : ['-c:a', 'copy']) : []),
      '-max_muxing_queue_size', '4096',
      '-f', 'segment', '-segment_format', 'mpegts',
      ...(times.length ? ['-segment_times', times.join(','), '-segment_time_delta', '0.1'] : ['-segment_time', '100000']),
      '-segment_start_number', String(start),
      join(session.dir, `j${id}_%06d.ts`),
      ...subtitles
    ]
    mediaLog('remux.start', { job: id, segments: `${start}-${end - 1}`, from: +at.toFixed(1), to: stopAt === null ? 'end' : +stopAt.toFixed(1), subtitles: session.subtitleStreams.length })
    this.proc = spawn(ffmpegBin(session.ffmpeg, 'ffmpeg'), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    this.proc.stderr!.setEncoding('utf8').on('data', (d: string) => { this.stderr = (this.stderr + d).slice(-2000) })
    this.proc.on('error', err => { this.stderr += String(err); this.finish(-1) })
    this.proc.on('close', code => this.finish(code ?? -1))
    // FFmpeg closes a segment before opening the next, so segment n is
    // complete once n + 1 exists. (Its -segment_list output is buffered and
    // arrives in batches, too late to use.)
    this.poll = setInterval(() => { while (this.running && existsSync(this.file(this.next + 1))) this.completed(this.next) }, 50)
  }

  private poll: ReturnType<typeof setInterval>
  private file(n: number) { return join(this.session.dir, `j${this.id}_${String(n).padStart(6, '0')}.ts`) }

  private completed(n: number) {
    // Past the range, `-to` may have cut the segment short: never serve it.
    if (n >= this.end || !this.running) { this.stop('range-done'); return }
    this.next = n + 1
    this.session.segmentReady(n, this.file(n))
    // Done with its range, or caught up with segments another run already made.
    if (this.next >= this.end) this.stop('range-done')
    else if (this.session.isReady(this.next)) this.stop('caught-up')
  }

  covers(n: number) { return this.running && n >= this.next && n < this.end }

  stop(reason: StopReason) {
    if (!this.running) return
    this.stopReason = reason
    this.running = false
    this.proc.kill()
  }

  /** FFmpeg has exited: its subtitle files are complete. */
  ended = false
  private finish(code: number) {
    if (this.ended) return
    this.ended = true
    clearInterval(this.poll)
    // Still `running` here means FFmpeg exited by itself rather than being stopped.
    if (this.running) {
      // At the end of the file the last segment has no successor: a clean exit completes it.
      const last = this.session.segments.length - 1
      if (code === 0 && this.end === last + 1 && this.next === last && existsSync(this.file(last))) this.completed(last)
      else if (code !== 0) {
        console.error(`FFmpeg run ${this.id} failed (${code}):`, this.stderr.trim().slice(-500))
        // A subtitle track FFmpeg can't convert mustn't stop the picture: later runs leave them out.
        // (Only for that: a network failure says nothing about the subtitles.)
        if (this.next === this.start && this.subtitleFiles.size && /subtitle|webvtt|\.vtt\b/i.test(this.stderr)) this.session.dropSubtitles(this.stderr.trim().slice(-200))
      }
    }
    mediaLog('remux.stop', {
      job: this.id, reason: this.stopReason ?? (code === 0 ? 'file-end' : `ffmpeg-exit-${code}`),
      made: this.next - this.start, of: this.end - this.start, seconds: +((Date.now() - this.began) / 1000).toFixed(1)
    })
    this.running = false
    this.session.jobEnded(this)
  }
}

class RemuxSession {
  readonly id = randomBytes(9).toString('base64url')
  readonly dir: string
  readonly segments: Segment[]
  subtitleStreams: number[]
  private ready = new Map<number, string>()
  private jobs: Job[] = []
  /** Every run so far, for the subtitle lines each one wrote. */
  private allJobs: Job[] = []
  private subtitleText = new Map<string, string>()
  private waiters = new Map<number, Set<(ok: boolean) => void>>()
  private recent: { n: number; at: number }[] = []
  private nextJob = 0
  lastActivity = Date.now()
  disposed = false

  /**
   * `file`: the file's identity (it changes when the resume cache hands over a saved copy to the real file, see
   * `retagRemux`). `url`: where runs read the file (the cache); it changes when the file is opened again.
   * `keyframes`: kept so the same file can be converted again without reading its index.
   */
  constructor(public file: string, public url: string, readonly plan: PlaybackPlan, readonly keyframes: number[] | null, readonly ffmpeg: string, root: string) {
    this.segments = buildSegments(plan.duration, keyframes)
    this.subtitleStreams = subtitleTracks(plan).map(s => s.index)
    this.dir = join(root, this.id)
    mkdirSync(this.dir, { recursive: true })
  }

  playlist(): string {
    const longest = Math.ceil(Math.max(...this.segments.map(s => s.end - s.start)))
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD', `#EXT-X-TARGETDURATION:${longest}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-INDEPENDENT-SEGMENTS']
    this.segments.forEach((s, i) => lines.push(`#EXTINF:${(s.end - s.start).toFixed(3)},`, `${i}.ts`))
    lines.push('#EXT-X-ENDLIST', '')
    return lines.join('\n')
  }

  isReady(n: number) { return this.ready.has(n) }

  /** The end (seconds) of the segments made, unbroken, from the one holding `t`. */
  madeUntil(t: number): number {
    let n = Math.max(0, this.segments.findLastIndex(s => s.start <= t))
    while (n < this.segments.length && this.ready.has(n)) n++
    return n > 0 ? this.segments[n - 1].end : 0
  }

  dropSubtitles(error: string) {
    if (!this.subtitleStreams.length) return
    mediaLog('remux.no-subtitles', { session: this.id, error })
    this.subtitleStreams = []
  }

  segmentReady(n: number, file: string) {
    if (this.disposed) return
    if (this.ready.has(n)) { unlink(file, () => {}); return }
    this.ready.set(n, file)
    this.wake(n, true)
  }

  jobEnded(job: Job) {
    this.jobs = this.jobs.filter(j => j !== job)
    // Anyone waiting on a segment no other run will make gets an error; hls.js retries.
    for (const n of [...this.waiters.keys()]) if (!this.ready.has(n) && !this.jobs.some(j => j.covers(n))) this.wake(n, false)
  }

  private wake(n: number, ok: boolean) {
    const w = this.waiters.get(n)
    if (!w) return
    this.waiters.delete(n)
    for (const f of w) f(ok)
  }

  private startJob(n: number, why: string): Job {
    const running = this.jobs.filter(j => j.running)
    if (running.length >= MAX_JOBS) {
      const lru = running.sort((a, b) => a.lastUsed - b.lastUsed)[0]
      mediaLog('remux.evict', { job: lru.id, for: n })
      lru.stop('evicted')
    }
    const s = this.segments
    let end = n + 1
    while (end < s.length && s[end].start < s[n].start + JOB_SECONDS && !this.ready.has(end)) end++
    const job = new Job(this, n, end, ++this.nextJob)
    mediaLog('remux.why', { job: job.id, why })
    this.jobs.push(job)
    this.allJobs.push(job)
    return job
  }

  /** Starts a run for the first segment in front of `n` that nothing is making yet. */
  private keepAhead(n: number) {
    const horizon = this.segments[n].start + AHEAD_SECONDS
    for (let m = n; m < this.segments.length && this.segments[m].start < horizon; m++) {
      if (this.ready.has(m) || this.jobs.some(j => j.covers(m))) continue
      if (this.jobs.filter(j => j.running).length < MAX_JOBS) this.startJob(m, `ahead of segment ${n}`)
      return
    }
  }

  /** Deletes segments well behind everything requested recently. */
  private trim() {
    const now = Date.now()
    this.recent = this.recent.filter(r => now - r.at < 60_000)
    if (!this.recent.length) return
    const oldest = Math.min(...this.recent.map(r => this.segments[r.n].start))
    for (const [n, file] of this.ready) {
      if (this.segments[n].end < oldest - KEEP_BEHIND_SECONDS) { this.ready.delete(n); unlink(file, () => {}) }
    }
  }

  /** Path of segment `n` once it exists, or null if it couldn't be made. */
  async segment(n: number): Promise<string | null> {
    this.lastActivity = Date.now()
    this.recent.push({ n, at: Date.now() })
    this.trim()
    let file = this.ready.get(n)
    if (!file) {
      const s = this.segments
      const near = this.jobs.find(j => j.covers(n) && s[n].start - s[j.next].start <= WAIT_AHEAD_SECONDS)
      const job = near ?? this.startJob(n, `segment ${n} requested, nothing making it`)
      job.lastUsed = Date.now()
      const asked = Date.now()
      const ok = await new Promise<boolean>(resolve => {
        const set = this.waiters.get(n) ?? new Set()
        const timer = setTimeout(() => { set.delete(done); resolve(false) }, SEGMENT_TIMEOUT_MS)
        const done = (v: boolean) => { clearTimeout(timer); resolve(v) }
        set.add(done)
        this.waiters.set(n, set)
      })
      file = ok ? this.ready.get(n) : undefined
      if (Date.now() - asked > 2000 || !file) mediaLog('remux.wait', { segment: n, ms: Date.now() - asked, ok: !!file })
      if (!file) return null
    }
    for (const j of this.jobs) if (j.start <= n && n < j.end) j.lastUsed = Date.now()
    this.keepAhead(n)
    return file
  }

  /** Stretches of the file (seconds) the runs so far have read, so their subtitle lines are complete there. */
  coverage(): [number, number][] {
    const s = this.segments
    const spans = this.allJobs
      .map(j => [s[j.start].start, j.next < s.length ? s[j.next].start : s[s.length - 1].end] as [number, number])
      .filter(([a, b]) => b > a)
      .sort((x, y) => x[0] - y[0])
    const out: [number, number][] = []
    for (const [a, b] of spans) {
      const last = out[out.length - 1]
      if (last && a <= last[1] + 0.5) last[1] = Math.max(last[1], b)
      else out.push([a, b])
    }
    return out
  }

  /** Subtitle lines of one track that the runs so far have read. */
  subtitles(stream: number): string {
    this.lastActivity = Date.now()
    const parts: { text: string; done: boolean }[] = []
    for (const job of this.allJobs) {
      const file = job.subtitleFiles.get(stream)
      if (!file) continue
      let text = this.subtitleText.get(file)
      if (text === undefined) {
        try { text = readFileSync(file, 'utf8') } catch { text = '' }
        // A finished run's file won't change again.
        if (job.ended) this.subtitleText.set(file, text)
      }
      parts.push({ text, done: job.ended })
    }
    return vttFile(mergeCueBlocks(parts), false)
  }

  /** Nobody is asking (a long pause): the runs stop. The next request starts one again where it's needed. */
  rest() {
    for (const j of this.jobs) j.stop('idle')
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const j of this.jobs) j.stop('disposed')
    for (const n of [...this.waiters.keys()]) this.wake(n, false)
    // FFmpeg may still hold the last file open for a moment after being killed.
    setTimeout(() => rmSync(this.dir, { recursive: true, force: true }), 1500)
  }
}

// ── Embedded subtitles ───────────────────────────────────────────────
// Chromium can't read subtitle tracks inside MKV/MP4 files.

/** A track of a remuxed file: its lines come from the remux runs. */
class RemuxSubtitle {
  readonly id = randomBytes(9).toString('base64url')
  disposed = false
  constructor(readonly file: string, private stream: number) {}
  text(): string {
    const session = [...sessions.values()].find(s => s.file === this.file && !s.disposed)
    return session ? session.subtitles(this.stream) : vttFile([], false)
  }
  dispose() { this.disposed = true }
}

/** Seconds of subtitles one read of a directly played file covers. */
const DIRECT_READ_SECONDS = 150
/** The next read starts when the viewer is this close to the end of what's been read. */
const DIRECT_READ_BEFORE = 60
const MAX_DIRECT_READS = 2

interface DirectRead { from: number; to: number; text: string; done: boolean; reached: number; proc: ChildProcess }

/**
 * A track of a file Chromium plays itself. FFmpeg reads it from the cache in
 * stretches of a few minutes just ahead of the viewer: Chromium then reads
 * the same bytes from the cache, so the subtitles cost no extra download.
 * Nothing before the starting point is read until the viewer goes back.
 */
class DirectSubtitle {
  readonly id = randomBytes(9).toString('base64url')
  private reads: DirectRead[] = []
  disposed = false

  constructor(readonly file: string, private url: string, private stream: number, private ffmpeg: string) {}

  private run(from: number) {
    const to = from + DIRECT_READ_SECONDS
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-user_agent', DESKTOP_UA,
      '-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5', '-rw_timeout', '30000000',
      ...(from > 0 ? ['-ss', from.toFixed(3)] : []), '-i', this.url, '-copyts', '-to', to.toFixed(3),
      '-map', `0:${this.stream}`, '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', 'pipe:1']
    const proc = spawn(ffmpegBin(this.ffmpeg, 'ffmpeg'), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const read: DirectRead = { from, to, text: '', done: false, reached: from, proc }
    this.reads.push(read)
    mediaLog('subs.read', { track: this.id, stream: this.stream, from: +from.toFixed(1), to: +to.toFixed(1) })
    proc.stdout!.setEncoding('utf8').on('data', (d: string) => {
      read.text += d
      const last = lastCueStart(d)
      if (last !== null) read.reached = Math.max(read.reached, last)
    })
    proc.on('close', () => { read.done = true })
    proc.on('error', () => { read.done = true })
  }

  /** WebVTT of everything read so far. `at` is the viewer's position; nothing new is read while `paused`. */
  text(at: number, paused: boolean): string {
    if (!paused) {
      const here = this.reads.find(r => r.from <= at + 1 && at < r.to)
      if (!here) {
        // A jump somewhere nothing covers: reads elsewhere stop, one starts here.
        for (const r of this.reads) if (!r.done) { r.proc.kill(); r.done = true; r.to = r.reached }
        this.run(Math.max(0, at - 5))
      } else if (here.to - at < DIRECT_READ_BEFORE && !this.reads.some(r => r.from <= here.to && r.to > here.to)) {
        if (this.reads.filter(r => !r.done).length < MAX_DIRECT_READS) this.run(Math.max(0, here.to - 5))
      }
    }
    return vttFile(mergeCueBlocks(this.reads), false)
  }

  dispose() {
    this.disposed = true
    for (const r of this.reads) if (!r.done) r.proc.kill()
  }
}

/**
 * A downloaded subtitle (SubDL, OpenSubtitles), fetched on first request. With
 * `retime` (subtitles/sync.ts) its lines are moved to the playing file's time.
 */
class RemoteSubtitle {
  readonly id = randomBytes(9).toString('base64url')
  private loading: Promise<string> | null = null
  disposed = false
  constructor(readonly file: string, private load: () => Promise<string>, private retime?: (raw: string, view: PlayView) => string) {}
  async text(view: PlayView): Promise<string> {
    this.loading ??= this.load().catch(err => { this.loading = null; throw err })
    const raw = await this.loading
    return this.retime ? this.retime(raw, view) : raw
  }
  dispose() { this.disposed = true }
}

type SubtitleSource = RemuxSubtitle | DirectSubtitle | RemoteSubtitle

// ── Local HTTP server ────────────────────────────────────────────────
const secret = randomBytes(18).toString('base64url')
const sessions = new Map<string, RemuxSession>()
const subtitles = new Map<string, SubtitleSource>()
let server: Server | null = null
let port = 0
let sweeper: ReturnType<typeof setInterval> | null = null
const root = () => join(app.getPath('temp'), 'vela-stream')

function cors(res: ServerResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', '*')
  res.setHeader('Cache-Control', 'no-store')
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  cors(res)
  // Only this app's own requests: right host (no DNS rebinding) and the secret path.
  if (req.headers.host !== `127.0.0.1:${port}`) { res.writeHead(403).end(); return }
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return }
  const sub = /^\/([\w-]+)\/sub\/([\w-]+)\.vtt(?:\?([\w=&.-]*))?$/.exec(req.url ?? '')
  if (sub) {
    const source = sub[1] === secret ? subtitles.get(sub[2]) : undefined
    if (!source || source.disposed) { res.writeHead(404).end(); return }
    const query = new URLSearchParams(sub[3] ?? '')
    const at = Math.max(0, Number(query.get('at')) || 0)
    let body: string
    try {
      body = source instanceof DirectSubtitle ? source.text(at, query.get('paused') === '1')
        : source instanceof RemoteSubtitle
          ? await source.text({ at, ahead: Math.max(0, Number(query.get('ahead')) || 0), behind: Math.max(0, Number(query.get('behind')) || 0) })
          : source.text()
    } catch { res.writeHead(502).end(); return }
    if (res.destroyed) return
    res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
    res.end(req.method === 'HEAD' ? undefined : body)
    return
  }
  const m = /^\/([\w-]+)\/([\w-]+)\/(index\.m3u8|(\d+)\.ts)$/.exec(req.url ?? '')
  const session = m && m[1] === secret ? sessions.get(m[2]) : undefined
  if (!m || !session || session.disposed) { res.writeHead(404).end(); return }
  if (m[3] === 'index.m3u8') {
    session.lastActivity = Date.now()
    const body = session.playlist()
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': Buffer.byteLength(body) })
    res.end(req.method === 'HEAD' ? undefined : body)
    return
  }
  const n = Number(m[4])
  if (!(n >= 0 && n < session.segments.length)) { res.writeHead(404).end(); return }
  const file = await session.segment(n)
  if (res.destroyed) return
  if (!file) { res.writeHead(503, { 'Retry-After': '1' }).end(); return }
  let size = 0
  try { size = statSync(file).size } catch { res.writeHead(503).end(); return }
  res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': size })
  if (req.method === 'HEAD') { res.end(); return }
  const stream = createReadStream(file)
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}

async function ensureServer(): Promise<void> {
  if (server) return
  rmSync(root(), { recursive: true, force: true })
  mkdirSync(root(), { recursive: true })
  const s = createServer((req, res) => { handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end() }) })
  await new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', () => resolve()) })
  server = s
  port = (s.address() as AddressInfo).port
  sweeper = setInterval(() => {
    for (const [id, x] of sessions) {
      const idle = Date.now() - x.lastActivity
      if (idle > FORGET_MS) { x.dispose(); sessions.delete(id) }
      else if (idle > IDLE_MS) x.rest()
    }
  }, 30_000)
  app.on('will-quit', stopRemux)
}

export function stopRemux() {
  closeRemux()
  if (sweeper) clearInterval(sweeper)
  sweeper = null
  server?.close()
  server = null
}

/**
 * Local HLS playlist URL for a file. `file` is the file's identity (as in the
 * cache) and `url` where FFmpeg reads it. One playback at a time: any other
 * file is stopped. The same file reuses its session (and ready segments).
 */
export async function openRemux(file: string, url: string, plan: PlaybackPlan, opts: { keyframes?: number[] | null } = {}): Promise<string> {
  const ffmpeg = ffmpegDir()
  if (!ffmpeg) throw new Error('FFmpeg is missing from this install.')
  if (!plan.duration) throw new Error('Couldn’t read this file’s length.')
  await ensureServer()
  focusFile(file)
  let session = [...sessions.values()].find(x => x.file === file && !x.disposed)
  if (!session) {
    // Keyframes the caller already has (a saved copy converted again) save reading the file's index.
    const keyframes = opts.keyframes !== undefined ? opts.keyframes : await keyframeTimes(url.replace(/\?for=[\w-]*$/, '?for=keyframes'), plan.container)
    session = new RemuxSession(file, url, plan, keyframes, ffmpeg, root())
    sessions.set(session.id, session)
    mediaLog('remux.open', { session: session.id, segments: session.segments.length, keyframes: !!keyframes, subtitleTracks: session.subtitleStreams.length })
  } else {
    // Opened again (a reload): its segments stay, new runs read the file where the cache serves it now.
    session.url = url
  }
  return `http://127.0.0.1:${port}/${secret}/${session.id}/index.m3u8`
}

/** The converter behind a local playlist address, if it is still open. */
function sessionFor(playlist: string): RemuxSession | undefined {
  const id = /\/([\w-]+)\/index\.m3u8$/.exec(playlist)?.[1]
  return id ? sessions.get(id) : undefined
}

/** The keyframes a converter cuts on, so the same file can be converted again without reading its index. */
export function remuxKeyframes(playlist: string): number[] | null | undefined {
  return sessionFor(playlist)?.keyframes
}

/** How far (seconds) the converter has made the video, unbroken, from `t`: what it has downloaded ahead of the viewer. */
export function remuxMadeUntil(playlist: string, t: number): number | null {
  return sessionFor(playlist)?.madeUntil(t) ?? null
}

/** The file a converter is for has a new identity (it was opened before its real address was known). */
export function retagRemux(playlist: string, file: string) {
  const s = sessionFor(playlist)
  if (s) s.file = file
}

/** Drops every subtitle track of `file` (it is being opened again; the new opening lists its own). */
export function forgetSubtitles(file: string) {
  for (const [id, x] of subtitles) if (x.file === file) { x.dispose(); subtitles.delete(id) }
}

/**
 * The lines (WebVTT) of one of `file`'s own subtitle tracks that its remux runs have read so far, and the
 * stretches of the file they cover. Null when the file isn't being remuxed or that track isn't collected.
 */
export function remuxedLines(file: string, stream: number): { text: string; covered: [number, number][] } | null {
  const session = [...sessions.values()].find(s => s.file === file && !s.disposed)
  return session && session.subtitleStreams.includes(stream) ? { text: session.subtitles(stream), covered: session.coverage() } : null
}

/** Stops streams and subtitle reads for every file except `file`. */
export function focusFile(file: string) {
  for (const [id, x] of sessions) if (x.file !== file) { x.dispose(); sessions.delete(id) }
  for (const [id, x] of subtitles) if (x.file !== file) { x.dispose(); subtitles.delete(id) }
  stopSyncExcept(file)
}

export interface EmbeddedSubtitle { label: string; url: string; referer: string; origin: 'file' }

const LANGUAGES: Record<string, string> = {
  eng: 'English', en: 'English', spa: 'Spanish', es: 'Spanish', fre: 'French', fra: 'French', fr: 'French', ger: 'German', deu: 'German', de: 'German',
  ita: 'Italian', it: 'Italian', por: 'Portuguese', pt: 'Portuguese', dut: 'Dutch', nld: 'Dutch', ara: 'Arabic', rus: 'Russian', jpn: 'Japanese', ja: 'Japanese',
  kor: 'Korean', chi: 'Chinese', zho: 'Chinese', hin: 'Hindi', tur: 'Turkish', pol: 'Polish', swe: 'Swedish', nor: 'Norwegian', dan: 'Danish', fin: 'Finnish'
}

/**
 * Local WebVTT URLs for a file's text subtitle tracks, English first. For a
 * remuxed file the lines come from the remux runs; for one Chromium plays
 * directly they are read from `url` (the cache) just ahead of the viewer.
 * The tracks of an earlier opening of the same file are dropped.
 */
export async function embeddedSubtitles(file: string, url: string, plan: PlaybackPlan): Promise<EmbeddedSubtitle[]> {
  const ffmpeg = ffmpegDir()
  if (!ffmpeg || !plan.subtitles.length) return []
  await ensureServer()
  focusFile(file)
  for (const [id, x] of subtitles) if (!(x instanceof RemoteSubtitle)) { x.dispose(); subtitles.delete(id) }
  return subtitleTracks(plan).map(t => {
    const lang = LANGUAGES[(t.tags?.language ?? '').toLowerCase()] ?? (t.tags?.language ? t.tags.language.toUpperCase() : 'Subtitles')
    const title = (t.tags?.title ?? '').trim()
    const notes = [
      t.disposition?.forced ? 'Forced' : '',
      t.disposition?.hearing_impaired || /\bSDH\b/i.test(title) ? 'SDH' : '',
      title && !/^(sdh|forced|full|english|eng)$/i.test(title) && title.length < 30 ? title : ''
    ].filter(Boolean)
    const source = plan.direct ? new DirectSubtitle(file, url, t.index, ffmpeg) : new RemuxSubtitle(file, t.index)
    subtitles.set(source.id, source)
    return { label: `${lang}${notes.length ? ` (${notes.join(', ')})` : ''}`, url: `http://127.0.0.1:${port}/${secret}/sub/${source.id}.vtt`, referer: '', origin: 'file' as const }
  })
}

/**
 * Local URL for a subtitle that main downloads on first request (`load`
 * returns SRT or WebVTT text). Tied to the playing file `file`. `retime`
 * gets the downloaded text and the viewer's position on every request.
 */
export async function remoteSubtitle(file: string, load: () => Promise<string>, retime?: (raw: string, view: PlayView) => string): Promise<string> {
  await ensureServer()
  const sub = new RemoteSubtitle(file, load, retime)
  subtitles.set(sub.id, sub)
  return `http://127.0.0.1:${port}/${secret}/sub/${sub.id}.vtt`
}

/** Stops every local stream and subtitle read (the player closed or left Torrentio). */
export function closeRemux() {
  for (const x of sessions.values()) x.dispose()
  sessions.clear()
  for (const x of subtitles.values()) x.dispose()
  subtitles.clear()
  stopSyncExcept()
}
