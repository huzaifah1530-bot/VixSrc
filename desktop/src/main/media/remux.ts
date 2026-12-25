// Local HLS stream for files Chromium can't play as they are (Dolby / DTS
// audio, or the wanted audio track isn't the first). FFmpeg reads the
// Real-Debrid file with range requests, copies the video untouched, converts
// only the audio to AAC, and writes MPEG-TS segments that hls.js plays from
// http://127.0.0.1.
//
// The playlist covers the whole file from the start (cut on the file's own
// keyframes, see keyframes.ts), so the seek bar and duration are right.
// Segments are made on request: a seek or resume far from what's ready starts
// a new FFmpeg run at that keyframe, which takes about a second. Each run
// makes a few minutes of media (20–70× faster than real time) and stops, and
// the next one starts before playback gets there.
import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, rmSync, statSync, unlink } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DESKTOP_UA } from '../http'
import { resumeStore } from '../resumeCache/instance'
import { loadRemux, restoreRemuxFiles, sameCut, saveRemux, saveRemuxSync, type LoadedRemux, type SavedPlan } from '../resumeCache/remuxStore'
import { ffmpegBin, ffmpegDir, type PlaybackPlan } from './ffmpeg'
import { keyframeTimes } from './keyframes'

/** Segments are at least this long, cut on the next keyframe. */
const TARGET_SEGMENT = 4
/** Without a keyframe index: fixed-length segments (FFmpeg starts on the keyframe before). */
const FALLBACK_SEGMENT = 6
/** Media one FFmpeg run makes before it stops. */
const JOB_SECONDS = 240
/** Kept ready in front of the latest request. */
const AHEAD_SECONDS = 90
/** A run this close to a wanted segment is waited for rather than replaced. */
const WAIT_AHEAD_SECONDS = 45
/** Segments further than this behind every recent request are deleted. */
const KEEP_BEHIND_SECONDS = 180
/** The player and the auto-caption reader can each need a run, plus one starting ahead. */
const MAX_JOBS = 3
const SEGMENT_TIMEOUT_MS = 45_000
const IDLE_MS = 5 * 60_000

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

class Job {
  readonly id: number
  /** Next segment this run will finish. */
  next: number
  running = true
  lastUsed = Date.now()
  private proc: ChildProcess
  private stderr = ''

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
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-user_agent', DESKTOP_UA, '-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5',
      // Seek to the keyframe this segment starts on. FFmpeg aims 0.13 s
      // before -ss for B-frame video (its DTS heuristic), so aim 0.2 s past
      // the keyframe; any less lands on the keyframe before, and the whole
      // timeline (and subtitles) end up one keyframe gap early.
      ...(at > 0 ? ['-noaccurate_seek', '-ss', (at + 0.2).toFixed(3)] : []),
      '-i', session.url!,
      '-copyts', '-avoid_negative_ts', 'disabled',
      ...(stopAt !== null ? ['-to', (stopAt + 2).toFixed(3)] : []),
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
      join(session.dir, `j${id}_%06d.ts`)
    ]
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
    if (n >= this.end || !this.running) { this.stop(); return }
    this.next = n + 1
    this.session.segmentReady(n, this.file(n))
    // Done with its range, or caught up with segments another run already made.
    if (this.next >= this.end || this.session.isReady(this.next)) this.stop()
  }

  covers(n: number) { return this.running && n >= this.next && n < this.end }

  stop() { if (this.running) { this.running = false; this.proc.kill() } }

  private ended = false
  private finish(code: number) {
    if (this.ended) return
    this.ended = true
    clearInterval(this.poll)
    // Still `running` here means FFmpeg exited by itself rather than being stopped.
    if (this.running) {
      // At the end of the file the last segment has no successor: a clean exit completes it.
      const last = this.session.segments.length - 1
      if (code === 0 && this.end === last + 1 && this.next === last && existsSync(this.file(last))) this.completed(last)
      else if (code !== 0) console.error(`FFmpeg run ${this.id} failed (${code}):`, this.stderr.trim().slice(-500))
    }
    this.running = false
    this.session.jobEnded(this)
  }
}

class RemuxSession {
  readonly id = randomBytes(9).toString('base64url')
  readonly dir: string
  readonly segments: Segment[]
  private ready = new Map<number, string>()
  private jobs: Job[] = []
  private waiters = new Map<number, Set<(ok: boolean) => void>>()
  private recent: { n: number; at: number }[] = []
  private nextJob = 0
  lastActivity = Date.now()
  disposed = false

  /** The file. A session restored from the resume cache has none until `attach`. */
  url: string | null
  // Resume cache: the episode and file this session is for, and where the viewer last said they were.
  key: string | null = null
  release = ''
  resumePosition = 0
  /** The saved copy has been written (so closing doesn't write it again). */
  private resumeSaved = false
  /** A restored session waits here for its file. */
  awaitingFile = false
  private attached: Promise<void> | null = null
  private resolveAttached: (() => void) | null = null
  private attachFailed = false

  constructor(url: string | null, readonly plan: PlaybackPlan, keyframes: number[] | null, readonly ffmpeg: string, root: string, cuts?: Segment[]) {
    this.url = url
    this.segments = cuts ?? buildSegments(plan.duration, keyframes)
    this.dir = join(root, this.id)
    mkdirSync(this.dir, { recursive: true })
  }

  /** A session that plays saved segments straight away; the file is given later by `attach`. */
  static async restored(saved: LoadedRemux, key: string, ffmpeg: string, root: string): Promise<RemuxSession> {
    const p = saved.snapshot.plan
    const plan: PlaybackPlan = {
      direct: false, container: p.container, duration: p.duration, convertAudio: p.convertAudio, subtitles: [],
      video: { index: p.video.index, codec_type: 'video', codec_name: p.video.codec_name },
      audio: p.audio ? { index: p.audio.index, codec_type: 'audio', codec_name: p.audio.codec_name, channels: p.audio.channels } : null
    }
    const session = new RemuxSession(null, plan, null, ffmpeg, root, saved.snapshot.cuts)
    session.key = key
    session.release = saved.snapshot.release
    session.resumePosition = saved.snapshot.position
    session.awaitingFile = true
    session.attached = new Promise<void>(resolve => { session.resolveAttached = resolve })
    try {
      for (const [n, file] of await restoreRemuxFiles(saved, session.dir)) session.ready.set(n, file)
    } catch (err) { session.attachFailed = true; session.dispose(); throw err }
    return session
  }

  /**
   * Gives a restored session its file. False when the file isn't the one the saved segments came from (another
   * length, or cut on other keyframes), in which case nothing of the saved copy may be played.
   */
  attach(url: string, plan: PlaybackPlan, keyframes: number[] | null): boolean {
    if (!this.awaitingFile || this.disposed) return false
    const now = buildSegments(plan.duration, keyframes)
    const same = sameCut(this.segments, now) && plan.container === this.plan.container && plan.video.index === this.plan.video.index &&
      (plan.audio?.index ?? -1) === (this.plan.audio?.index ?? -1) && plan.convertAudio === this.plan.convertAudio &&
      Math.abs(plan.duration - this.plan.duration) < 2
    if (!same) { this.attachFailed = true; return false }
    this.url = url
    this.awaitingFile = false
    this.resolveAttached?.()
    // Carry on making what comes after the saved segments.
    let next = this.firstUnready(Math.max(0, this.segments.findLastIndex(s => s.start <= this.resumePosition)))
    if (next < this.segments.length) this.keepAhead(next)
    return true
  }

  private firstUnready(from: number): number {
    let n = from
    while (n < this.segments.length && this.ready.has(n)) n++
    return n
  }

  // MARK: Resume cache

  private savable(): { plan: SavedPlan } | null {
    if (!this.key || this.awaitingFile || this.attachFailed || !this.ready.size) return null
    const { video, audio, container, duration, convertAudio } = this.plan
    return {
      plan: {
        container, duration, convertAudio,
        video: { index: video.index, codec_name: video.codec_name },
        audio: audio ? { index: audio.index, codec_name: audio.codec_name, channels: audio.channels } : null
      }
    }
  }

  /** Keeps the segments the viewer hasn't reached for next time (Settings › Resume cache). */
  saveResume(position: number, sync = false): Promise<void> {
    const ok = this.savable()
    if (!ok || !this.key || this.resumeSaved) return Promise.resolve()
    this.resumeSaved = true
    this.resumePosition = position
    const args = [resumeStore(), this.key, this.release, ok.plan, this.segments, position, new Map(this.ready)] as const
    if (sync) { try { saveRemuxSync(...args) } catch { /* quitting */ } return Promise.resolve() }
    return saveRemux(...args).then(() => {}, () => {})
  }

  /** Nothing of this session is to be saved (its saved copy was found bad). */
  markNotSavable() { this.attachFailed = true }

  /** Waits for the file to be attached (restored sessions); false if it never will be. */
  private async haveFile(): Promise<boolean> {
    if (this.url !== null) return true
    if (!this.attached) return false
    await Promise.race([this.attached, new Promise<void>(resolve => setTimeout(resolve, SEGMENT_TIMEOUT_MS))])
    return this.url !== null && !this.disposed
  }

  playlist(): string {
    const longest = Math.ceil(Math.max(...this.segments.map(s => s.end - s.start)))
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD', `#EXT-X-TARGETDURATION:${longest}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-INDEPENDENT-SEGMENTS']
    this.segments.forEach((s, i) => lines.push(`#EXTINF:${(s.end - s.start).toFixed(3)},`, `${i}.ts`))
    lines.push('#EXT-X-ENDLIST', '')
    return lines.join('\n')
  }

  isReady(n: number) { return this.ready.has(n) }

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

  private startJob(n: number): Job {
    const running = this.jobs.filter(j => j.running)
    if (running.length >= MAX_JOBS) running.sort((a, b) => a.lastUsed - b.lastUsed)[0].stop()
    const s = this.segments
    let end = n + 1
    while (end < s.length && s[end].start < s[n].start + JOB_SECONDS && !this.ready.has(end)) end++
    const job = new Job(this, n, end, ++this.nextJob)
    this.jobs.push(job)
    return job
  }

  /** Starts a run for the first segment in front of `n` that nothing is making yet. */
  private keepAhead(n: number) {
    if (this.url === null) return
    const horizon = this.segments[n].start + AHEAD_SECONDS
    for (let m = n; m < this.segments.length && this.segments[m].start < horizon; m++) {
      if (this.ready.has(m) || this.jobs.some(j => j.covers(m))) continue
      if (this.jobs.filter(j => j.running).length < MAX_JOBS) this.startJob(m)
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
      if (!(await this.haveFile())) return null
      const near = this.jobs.find(j => j.covers(n) && s[n].start - s[j.next].start <= WAIT_AHEAD_SECONDS)
      const job = near ?? this.startJob(n)
      job.lastUsed = Date.now()
      const ok = await new Promise<boolean>(resolve => {
        const set = this.waiters.get(n) ?? new Set()
        const timer = setTimeout(() => { set.delete(done); resolve(false) }, SEGMENT_TIMEOUT_MS)
        const done = (v: boolean) => { clearTimeout(timer); resolve(v) }
        set.add(done)
        this.waiters.set(n, set)
      })
      file = ok ? this.ready.get(n) : undefined
      if (!file) return null
    }
    for (const j of this.jobs) if (j.start <= n && n < j.end) j.lastUsed = Date.now()
    this.keepAhead(n)
    return file
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const j of this.jobs) j.stop()
    for (const n of [...this.waiters.keys()]) this.wake(n, false)
    // FFmpeg may still hold the last file open for a moment after being killed.
    // What the viewer hasn't reached is kept for next time (Resume cache) before the folder goes.
    void this.saveResume(this.resumePosition).finally(() => setTimeout(() => rmSync(this.dir, { recursive: true, force: true }), 1500))
  }
}

// ── Embedded subtitles ───────────────────────────────────────────────
// Chromium can't read subtitle tracks inside MKV/MP4 files. FFmpeg can, but
// it has to read through the whole file to find them (a few GB). A read
// starts at the viewer's position, so the next lines arrive within a second,
// and a second one fills in everything before it. The player asks again
// every few seconds with its position; a seek past what any read will reach
// soon starts a new read there.
const INCOMPLETE = 'NOTE vela-incomplete'
const SUB_OVERLAP = 15

/** A read that's this close behind a position will reach it within a few seconds. */
const SUB_CATCH_UP = 20
const MAX_SUB_READS = 3

interface SubtitleRead { from: number; to: number | null; text: string; done: boolean; stopped?: boolean; reached: number; proc: ChildProcess }

class SubtitleExtract {
  readonly id = randomBytes(9).toString('base64url')
  private parts: SubtitleRead[] = []
  disposed = false

  constructor(readonly url: string, private stream: number, private ffmpeg: string) {}

  /** Some read has the lines at `at` already, or will within seconds. */
  private covered(at: number) {
    return this.parts.some(p => p.from <= at + 1 && (p.done ? (p.to === null || at <= p.to) : at <= p.reached + SUB_CATCH_UP))
  }

  private run(from: number, to: number | null) {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-user_agent', DESKTOP_UA,
      '-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5',
      // Read at 8× real time after the first two minutes: far ahead of the
      // picture, without taking the whole connection from playback.
      '-readrate', '8', '-readrate_initial_burst', '120',
      ...(from > 0 ? ['-ss', from.toFixed(3)] : []), '-i', this.url, '-copyts',
      ...(to !== null ? ['-to', to.toFixed(3)] : []),
      '-map', `0:${this.stream}`, '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', 'pipe:1']
    const proc = spawn(ffmpegBin(this.ffmpeg, 'ffmpeg'), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const part: SubtitleRead = { from, to, text: '', done: false, reached: from, proc }
    this.parts.push(part)
    proc.stdout!.setEncoding('utf8').on('data', (d: string) => {
      part.text += d
      // How far this read has got: the start of the last cue so far.
      const stamps = [...d.matchAll(/(\d+):(\d\d):(\d\d)\.(\d{3}) -->/g)]
      const last = stamps[stamps.length - 1]
      if (last) part.reached = Math.max(part.reached, +last[1] * 3600 + +last[2] * 60 + +last[3] + +last[4] / 1000)
    })
    proc.on('close', () => { part.done = true })
    proc.on('error', () => { part.done = true })
  }

  /** WebVTT of everything read so far; ends with a NOTE while still reading. */
  text(at: number): string {
    if (!this.parts.length) {
      this.run(Math.max(0, at - 5), null)
      if (at > SUB_OVERLAP) this.run(0, at + SUB_OVERLAP)
    } else if (!this.covered(at)) {
      // The viewer jumped somewhere no read will reach soon: start one there.
      const forward = this.parts.filter(p => !p.done && p.to === null)
      if (this.parts.filter(p => !p.done).length >= MAX_SUB_READS && forward.length) {
        // Keep what it read; it no longer covers anything after that.
        forward[0].to = forward[0].reached
        forward[0].stopped = true
        forward[0].proc.kill()
      }
      this.run(Math.max(0, at - 5), null)
    }
    const seen = new Set<string>()
    const cues: string[] = []
    for (const part of this.parts) {
      // Only complete cue blocks (the last one may still be arriving).
      const blocks = part.text.replace(/\r\n?/g, '\n').split(/\n{2,}/)
      if (!part.done) blocks.pop()
      for (const b of blocks) {
        const block = b.trim()
        if (!block.includes('-->')) continue
        const key = block.replace(/^[^\n]*?(?=\d+:\d)/, '')
        if (!seen.has(key)) { seen.add(key); cues.push(block) }
      }
    }
    // A stopped read leaves a gap, so the player keeps asking (and its position starts new reads).
    const complete = this.parts.length > 0 && this.parts.every(p => p.done && !p.stopped)
    return ['WEBVTT', ...cues, ...(complete ? [] : [INCOMPLETE]), ''].join('\n\n')
  }

  dispose() {
    this.disposed = true
    for (const p of this.parts) if (!p.done) p.proc.kill()
  }
}

/** A downloaded subtitle (e.g. from SubDL, unzipped in main), fetched on first request. */
class RemoteSubtitle {
  readonly id = randomBytes(9).toString('base64url')
  private loading: Promise<string> | null = null
  disposed = false
  constructor(readonly url: string, private load: () => Promise<string>) {}
  text(): Promise<string> {
    this.loading ??= this.load().catch(err => { this.loading = null; throw err })
    return this.loading
  }
  dispose() { this.disposed = true }
}

// ── Local HTTP server ────────────────────────────────────────────────
const secret = randomBytes(18).toString('base64url')
const sessions = new Map<string, RemuxSession>()
const subtitles = new Map<string, SubtitleExtract | RemoteSubtitle>()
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
  const sub = /^\/([\w-]+)\/sub\/([\w-]+)\.vtt(?:\?at=(\d+))?$/.exec(req.url ?? '')
  if (sub) {
    const extract = sub[1] === secret ? subtitles.get(sub[2]) : undefined
    if (!extract || extract.disposed) { res.writeHead(404).end(); return }
    let body: string
    try { body = await extract.text(Number(sub[3] ?? 0)) } catch { res.writeHead(502).end(); return }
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
    for (const [id, x] of sessions) if (Date.now() - x.lastActivity > IDLE_MS) { x.dispose(); sessions.delete(id) }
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
 * Local HLS playlist URL for a remote file. One playback at a time: any other
 * stream is stopped. The same file reuses its session (and ready segments).
 */
export async function openRemux(url: string, plan: PlaybackPlan, meta?: { key?: string; release?: string }): Promise<{ url: string; id: string }> {
  const ffmpeg = ffmpegDir()
  if (!ffmpeg) throw new Error('FFmpeg is missing from this install.')
  if (!plan.duration) throw new Error('Couldn’t read this file’s length.')
  await ensureServer()
  focusFile(url)
  const playlist = (s: RemuxSession) => ({ url: `http://127.0.0.1:${port}/${secret}/${s.id}/index.m3u8`, id: s.id })
  // This episode's saved segments are already playing: the file takes over from them, when it is the same file.
  const waiting = meta?.key ? [...sessions.values()].find(x => x.awaitingFile && x.key === meta.key && !x.disposed) : undefined
  if (waiting) {
    if (waiting.release === (meta?.release ?? '') && waiting.attach(url, plan, await keyframeTimes(url, plan.container))) {
      console.log('resume cache: file matches the saved segments; carrying on from where they end')
      return playlist(waiting)
    }
    // Not the saved file: nothing of the saved copy is played, and the file plays as usual.
    console.log('resume cache: the file isn’t the one the saved segments came from; dropping them')
    waiting.dispose()
    sessions.delete(waiting.id)
    resumeStore().remove(meta!.key!)
  }
  let session = [...sessions.values()].find(x => x.url === url && !x.disposed)
  if (!session) {
    const keyframes = await keyframeTimes(url, plan.container)
    session = new RemuxSession(url, plan, keyframes, ffmpeg, root())
    sessions.set(session.id, session)
  }
  if (meta?.key && !session.key) { session.key = meta.key; session.release = meta.release ?? '' }
  return playlist(session)
}

// ── Resume cache ─────────────────────────────────────────────────────
/**
 * A session made from the segments saved for `key`, playable at once, before the file has been looked up. The file is
 * handed over later by `openRemux`. Null when nothing usable is saved.
 */
export async function restoreRemuxSession(key: string, position: number): Promise<{ id: string; url: string; release: string } | null> {
  const ffmpeg = ffmpegDir()
  if (!ffmpeg) return null
  const saved = loadRemux(resumeStore(), key, position)
  if (!saved) return null
  await ensureServer()
  // One playback at a time: whatever else was converting stops.
  for (const [id, x] of sessions) { x.dispose(); sessions.delete(id) }
  const session = await RemuxSession.restored(saved, key, ffmpeg, root()).catch(() => null)
  if (!session) return null
  sessions.set(session.id, session)
  console.log(`resume cache: file segments restored (${saved.snapshot.segments.length} of ${session.segments.length}), playing before the file is opened`)
  return { id: session.id, url: `http://127.0.0.1:${port}/${secret}/${session.id}/index.m3u8`, release: session.release }
}

/** Where the viewer is, as the video plays. */
export function resumeNoteRemux(id: string, position: number) {
  const s = sessions.get(id)
  if (s) s.resumePosition = position
}

/** The player is done with this file: what the viewer hasn't reached is kept. */
export function resumeFinishRemux(id: string, position: number, _duration: number) {
  void sessions.get(id)?.saveResume(position)
}

/** The saved segments couldn't be played: forget them, and stop the session that was playing them. */
export function resumeDiscardRemux(id: string) {
  const s = sessions.get(id)
  if (!s) return
  if (s.key) resumeStore().remove(s.key)
  s.markNotSavable()
  s.dispose()
  sessions.delete(id)
}

/** The app is quitting: keep every conversion's segments where the viewer last was (synchronously: there is no later). */
export function saveRemuxOnQuit() {
  for (const s of sessions.values()) void s.saveResume(s.resumePosition, true)
}
/** Stops streams and subtitle reads for every file except `url`. */
export function focusFile(url: string) {
  for (const [id, x] of sessions) if (x.url !== url && !x.awaitingFile) { x.dispose(); sessions.delete(id) }
  for (const [id, x] of subtitles) if (x.url !== url) { x.dispose(); subtitles.delete(id) }
}

export interface EmbeddedSubtitle { label: string; url: string; referer: string; origin: 'file' }

const LANGUAGES: Record<string, string> = {
  eng: 'English', en: 'English', spa: 'Spanish', es: 'Spanish', fre: 'French', fra: 'French', fr: 'French', ger: 'German', deu: 'German', de: 'German',
  ita: 'Italian', it: 'Italian', por: 'Portuguese', pt: 'Portuguese', dut: 'Dutch', nld: 'Dutch', ara: 'Arabic', rus: 'Russian', jpn: 'Japanese', ja: 'Japanese',
  kor: 'Korean', chi: 'Chinese', zho: 'Chinese', hin: 'Hindi', tur: 'Turkish', pol: 'Polish', swe: 'Swedish', nor: 'Norwegian', dan: 'Danish', fin: 'Finnish'
}

/**
 * Local WebVTT URLs for a file's text subtitle tracks, English first. Each is
 * read from the file only once the player asks for it.
 */
export async function embeddedSubtitles(url: string, plan: PlaybackPlan): Promise<EmbeddedSubtitle[]> {
  const ffmpeg = ffmpegDir()
  if (!ffmpeg || !plan.subtitles.length) return []
  await ensureServer()
  focusFile(url)
  const english = (s: PlaybackPlan['subtitles'][number]) => /^(en|eng)$/i.test(s.tags?.language ?? '')
  const tracks = [...plan.subtitles].sort((a, b) => Number(english(b)) - Number(english(a))).slice(0, 12)
  return tracks.map(t => {
    const lang = LANGUAGES[(t.tags?.language ?? '').toLowerCase()] ?? (t.tags?.language ? t.tags.language.toUpperCase() : 'Subtitles')
    const title = (t.tags?.title ?? '').trim()
    const notes = [
      t.disposition?.forced ? 'Forced' : '',
      t.disposition?.hearing_impaired || /\bSDH\b/i.test(title) ? 'SDH' : '',
      title && !/^(sdh|forced|full|english|eng)$/i.test(title) && title.length < 30 ? title : ''
    ].filter(Boolean)
    const extract = new SubtitleExtract(url, t.index, ffmpeg)
    subtitles.set(extract.id, extract)
    return { label: `${lang}${notes.length ? ` (${notes.join(', ')})` : ''}`, url: `http://127.0.0.1:${port}/${secret}/sub/${extract.id}.vtt`, referer: '', origin: 'file' as const }
  })
}

/**
 * Local URL for a subtitle that main downloads on first request (`load`
 * returns SRT or WebVTT text). Tied to the playing file `fileUrl`.
 */
export async function remoteSubtitle(fileUrl: string, load: () => Promise<string>): Promise<string> {
  await ensureServer()
  const sub = new RemoteSubtitle(fileUrl, load)
  subtitles.set(sub.id, sub)
  return `http://127.0.0.1:${port}/${secret}/sub/${sub.id}.vtt`
}

/** Stops every local stream and subtitle read (the player closed or left Torrentio). */
export function closeRemux() {
  for (const x of sessions.values()) x.dispose()
  sessions.clear()
  for (const x of subtitles.values()) x.dispose()
  subtitles.clear()
}
