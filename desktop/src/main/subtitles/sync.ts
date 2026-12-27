// Automatic timing for third-party subtitles on Torrentio files (see
// align.ts for the method). While the viewer has one of those tracks on:
//
//   - Wherever they are, the two minutes from there are heard: when they agree
//     with each other the offset is used, a few seconds in. This happens again
//     whenever they're five minutes from every pair heard so far (they seek,
//     or watch on), so a jump from 40:00 to 5:00 is checked at 5:00 too.
//   - With a healthy buffer, a minute at 30 %, 55 % and 80 % of the file is
//     heard as well. Over minutes far apart, the speed of a subtitle made for
//     another frame rate shows, and offset and speed are found together.
//   - Every minute heard so far is lined up together (the timing for the whole
//     file). A pair that agrees with itself but not with that (a subtitle made
//     for a different cut) gets its own timing for the lines nearest it.
//
// Where playback has already read lines of the file's own subtitle track
// (the remux runs collect them), those stand in for the sound: they're exact
// and cost nothing.
//
// FFmpeg reads the local file cache like every other reader, so nothing is
// downloaded twice. Minutes playback hasn't downloaded yet are read only
// while the player has 30 s or more buffered (a connection that keeps up);
// a read like that stops if the buffer falls under 10 s, and on a slow
// connection only minutes the player has already downloaded are heard.
//
// What the windows found is kept per file, so another track, or the same one
// chosen again, is lined up without reading anything.
import { spawn, type ChildProcess } from 'node:child_process'
import { DESKTOP_UA } from '../http'
import { INCOMPLETE } from '../media/cues'
import { ffmpegBin, ffmpegDir, type PlaybackPlan, type ProbeStream } from '../media/ffmpeg'
import { mediaLog } from '../media/log'
import { anchorFor, anchorsFor, lineActivity, RATIOS, speechActivity, toVideoTime, type Anchor, type RefWindow, type Span } from './align'

/** A Torrentio file being played: its identity (as in the cache), where FFmpeg reads it, and its tracks. */
export interface SyncSource {
  file: string
  url: string
  plan: PlaybackPlan
  /**
   * What playback has already read of one of the file's own subtitle tracks (the remux runs collect every
   * track as they go): its lines as WebVTT, and the stretches of the file (seconds) they're complete for.
   * Those lines are a better reference than the sound, and free. Reading them for a window here would cost
   * more than the window itself (FFmpeg seeks minutes back for lines that started earlier, 2.4× the bytes of
   * the sound alone on Tears of Steel), so only lines playback has read are used.
   */
  ownLines?: (stream: number) => { text: string; covered: [number, number][] } | null
  /**
   * The file is on this computer (a finished download): reading any minute of it costs nothing, so the far minutes
   * are read straight away and the player's buffer doesn't matter.
   */
  local?: boolean
}

/** Where the viewer is, and how much the player has buffered around them (seconds), as the player says. */
export interface PlayView {
  at: number
  ahead: number
  behind: number
}

const WINDOW_SECONDS = 60
/** Where the far windows go, as parts of the file's length. */
const FAR_WINDOWS = [0.3, 0.55, 0.8]
const SAMPLE_RATE = 8000
/** Largest offset looked for, either way. */
const MAX_SHIFT = 300
/** A window of the file's own track needs this many lines to stand in for its sound. */
const MIN_TRACK_LINES = 6
const WINDOW_TIMEOUT_MS = 90_000
/** A pair of windows is heard where the viewer is when they're this far from every pair heard so far… */
const VERIFY_SECONDS = 300
/** …or this far, once the subtitle turned out to be for a different cut (to find where the cut is). */
const VERIFY_CUT_SECONDS = 120
const MAX_PAIRS = 16
/** Minutes playback hasn't downloaded are read only with this much buffered (the connection keeps up)… */
const HEALTHY_AHEAD = 30
/** …and a read like that stops when the buffer falls under this. */
const LOW_AHEAD = 10

// ── Subtitle text ───────────────────────────────────────────────────

export interface TextCue extends Span { text: string }

/** Cues of an SRT or WebVTT file, text kept as it is (the player strips the tags). */
export function parseCues(text: string): TextCue[] {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const cues: TextCue[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('-->')) continue
    const [a, b = ''] = lines[i].split('-->')
    const start = stamp(a.trim()), end = stamp(b.trim().split(/\s+/)[0] ?? '')
    const body: string[] = []
    while (i + 1 < lines.length && lines[i + 1].trim()) body.push(lines[++i])
    if (start !== null && end !== null && end > start && body.length) cues.push({ start, end, text: body.join('\n') })
  }
  return cues.sort((x, y) => x.start - y.start)
}

function stamp(s: string): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(s)
  if (!m) return null
  return (m[1] ? +m[1] * 3600 : 0) + +m[2] * 60 + +m[3] + (m[4] ? +m[4].padEnd(3, '0') / 1000 : 0)
}

const clock = (t: number) => {
  const ms = Math.round(Math.max(0, t) * 1000)
  const h = Math.floor(ms / 3_600_000), m = Math.floor(ms / 60_000) % 60, s = Math.floor(ms / 1000) % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}

/** What the player is told about a track's timing, on NOTE lines it reads. */
export const SYNC_NOTE = 'NOTE vela-sync'
/** Still listening, with no timing yet. */
export const SYNC_PENDING = 'NOTE vela-sync-pending'
/** Listened where the viewer is, and nothing matched clearly. */
export const SYNC_UNSURE = 'NOTE vela-sync-unsure'

/**
 * WebVTT of `cues`, each moved to the playing file's time by its timing (as they are without one). `notes`
 * go first. Marked incomplete unless `final`, so the player keeps asking (and saying where it is).
 */
function retimed(cues: TextCue[], anchors: Anchor[], notes: string[], final: boolean): string {
  const out = ['WEBVTT', ...notes]
  for (const c of cues) {
    const a = anchors.length ? anchorFor(anchors, c.start, WINDOW_SECONDS) : null
    const start = a ? toVideoTime(a, c.start) : c.start, end = a ? toVideoTime(a, c.end) : c.end
    if (end <= 0) continue
    out.push(`${clock(start)} --> ${clock(end)}\n${c.text}`)
  }
  if (!final) out.push(INCOMPLETE)
  return out.join('\n\n') + '\n'
}

// ── Reference: when people talk in the playing file ─────────────────

/** Whether a track has a centre channel (5.1, 7.1 and the like). */
function surround(audio: ProbeStream | null): boolean {
  if (!audio || (audio.channels ?? 2) < 3) return false
  return /^(3\.0|3\.1|4\.0|5\.0|5\.1|6\.0|6\.1|7\.0|7\.1)|FC/i.test(audio.channel_layout ?? '')
}

/** The file's own subtitle track to compare against: a full one, never forced lines or signs. */
function referenceTrack(plan: PlaybackPlan): ProbeStream | null {
  const full = plan.subtitles.filter(s => !s.disposition?.forced && !/forced|signs|songs|commentary/i.test(s.tags?.title ?? ''))
  return full.find(s => /^(en|eng)$/i.test(s.tags?.language ?? '')) ?? full[0] ?? null
}

/** A window that couldn't be read yet (the connection is slow and playback hasn't downloaded it): ask again later. */
type Deferred = 'deferred'

class FileReference {
  private windows = new Map<number, Promise<RefWindow | null | Deferred>>()
  private queue: Promise<unknown> = Promise.resolve()
  private procs = new Set<ChildProcess>()
  /** The read in progress of a minute playback hasn't downloaded yet, which stops if the buffer runs low. */
  private ahead: { start: number; proc: ChildProcess; stopped: boolean } | null = null
  private view: PlayView = { at: 0, ahead: 0, behind: 0 }
  private readonly track: ProbeStream | null
  disposed = false

  constructor(readonly source: SyncSource, private ffmpeg: string) {
    this.track = referenceTrack(source.plan)
  }

  get duration() { return this.source.plan.duration }

  /** Start of the window from `at`. */
  windowAt(at: number) {
    return Math.max(0, Math.min(Math.floor(at), Math.floor(this.duration - WINDOW_SECONDS)))
  }

  /**
   * The two minutes from the viewer at `at` (the one before, at the end of the file). Both are watched
   * next anyway, and two separate minutes have to agree before a timing is used.
   */
  near(at: number): number[] {
    const first = this.windowAt(at)
    const second = first + 2 * WINDOW_SECONDS <= this.duration ? first + WINDOW_SECONDS : first - WINDOW_SECONDS
    return second >= 0 ? [first, second] : [first]
  }

  /** Starts of the far windows, leaving out any that overlap `taken`. */
  far(taken: number[]): number[] {
    const out: number[] = []
    for (const part of FAR_WINDOWS) {
      const start = this.windowAt(part * this.duration)
      if ([...taken, ...out].every(s => Math.abs(s - start) >= WINDOW_SECONDS)) out.push(start)
    }
    return out
  }

  /** The player has this much buffered: whether minutes it hasn't downloaded may be read. */
  get fast() { return !!this.source.local || this.view.ahead >= HEALTHY_AHEAD }

  /** How long the last minutes took to read (ms), for the time estimate. */
  private readMs: number | null = null

  /**
   * About how many seconds until the minutes from `starts` are heard, for the notice in the player. They're read one
   * at a time, each about as long as the last ones took; one that can only be read once the player has it (a slow
   * connection) waits for that too (`waits`: it needs playback, so a paused player can't say).
   */
  eta(starts: number[]): { seconds: number; waits: boolean } {
    const each = (this.readMs ?? 6000) / 1000
    let seconds = 0
    let waits = false
    for (const s of starts) {
      if (this.ownWindow(s)) continue
      seconds += each
      if (!this.buffered(s) && !this.fast) {
        waits = true
        seconds = Math.max(seconds, s + WINDOW_SECONDS - (this.view.at + this.view.ahead) + each)
      }
    }
    return { seconds: seconds + 1, waits }
  }

  /** Whether the player has already downloaded all of the window from `start` (so reading it is free). */
  buffered(start: number) {
    if (this.source.local) return true
    const { at, ahead, behind } = this.view
    return start >= at - behind - 0.5 && start + WINDOW_SECONDS <= at + ahead + 0.5
  }

  /** Where the viewer is now. A read of a minute playback hasn't downloaded stops when the buffer runs low. */
  note(view: PlayView) {
    this.view = view
    const running = this.ahead
    if (running && !running.stopped && view.ahead < LOW_AHEAD && !this.buffered(running.start)) {
      running.stopped = true
      running.proc.kill()
      mediaLog('subs.sync.paused', { at: running.start, ahead: +view.ahead.toFixed(1) })
    }
  }

  /** One window, read once (later calls share it). Windows are read one at a time. */
  window(start: number): Promise<RefWindow | null | Deferred> {
    let w = this.windows.get(start)
    if (!w) {
      w = this.queue.then(() => (this.disposed ? null : this.read(start)))
      this.queue = w.catch(() => null)
      this.windows.set(start, w)
      // A window that has to wait is asked for again later.
      w.then(r => { if (r === 'deferred' && this.windows.get(start) === w) this.windows.delete(start) }, () => this.windows.delete(start))
    }
    return w
  }

  private read(start: number): Promise<RefWindow | null | Deferred> {
    const own = this.ownWindow(start)
    // Playback has read this minute and nobody talks in it: its sound has nothing to add either.
    if (own === 'quiet') return Promise.resolve(null)
    if (own) return Promise.resolve(own)
    const { plan, url } = this.source
    if (!plan.audio) return Promise.resolve(null)
    const free = this.buffered(start)
    if (!free && !this.fast) return Promise.resolve('deferred')
    // Surround mixes keep the dialogue in the centre channel, away from the score and effects; in stereo
    // it's what both sides share. Then the voice band only: rumble and hiss would count as talking.
    const dialogue = plan.audio.channels === 1 ? 'anull' : surround(plan.audio) ? 'pan=mono|c0=FC' : 'pan=mono|c0=0.5*c0+0.5*c1'
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-user_agent', DESKTOP_UA,
      '-ss', String(start), '-t', String(WINDOW_SECONDS), '-i', url,
      '-map', `0:${plan.audio.index}`, '-vn', '-af', `${dialogue},highpass=f=200,lowpass=f=3400`,
      '-ar', String(SAMPLE_RATE), '-ac', '1', '-f', 's16le', 'pipe:1'
    ]
    const began = Date.now()
    return new Promise(resolve => {
      const proc = spawn(ffmpegBin(this.ffmpeg, 'ffmpeg'), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      this.procs.add(proc)
      const running = free ? null : { start, proc, stopped: false }
      this.ahead = running
      const chunks: Buffer[] = []
      let stderr = ''
      proc.stdout!.on('data', (d: Buffer) => chunks.push(d))
      proc.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-500) })
      const timer = setTimeout(() => proc.kill(), WINDOW_TIMEOUT_MS)
      const done = (code: number | null) => {
        clearTimeout(timer)
        this.procs.delete(proc)
        if (this.ahead === running) this.ahead = null
        if (this.disposed) { resolve(null); return }
        if (running?.stopped) { resolve('deferred'); return }
        const took = Date.now() - began
        if (code === 0) this.readMs = this.readMs === null ? took : this.readMs * 0.5 + took * 0.5
        resolve(this.speech(start, Buffer.concat(chunks), code, stderr, Date.now() - began, free))
      }
      proc.on('close', done)
      proc.on('error', () => done(-1))
    })
  }

  /**
   * The file's own lines in a window, when playback has read all of it: a window, or 'quiet' when it has
   * too few lines to say anything. Null when playback hasn't read it (its sound is read instead).
   */
  private ownWindow(start: number): RefWindow | 'quiet' | null {
    if (!this.track || !this.source.ownLines) return null
    const end = start + WINDOW_SECONDS
    const own = this.source.ownLines(this.track.index)
    if (!own || !own.covered.some(([a, b]) => a <= start + 0.5 && b >= end - 0.5)) return null
    const lines = parseCues(own.text).filter(c => c.end > start && c.start < end)
    mediaLog('subs.sync.window', { at: start, ref: 'subtitles', lines: lines.length })
    return lines.length < MIN_TRACK_LINES ? 'quiet' : { start, kind: 'subtitles', values: lineActivity(lines, start, WINDOW_SECONDS) }
  }

  private speech(start: number, pcm: Buffer, code: number | null, stderr: string, ms: number, buffered: boolean): RefWindow | null {
    const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.length & ~1)))
    if (samples.length < SAMPLE_RATE * 10) {
      mediaLog('subs.sync.window', { at: start, ref: 'none', code, error: stderr.trim().slice(-200), ms })
      return null
    }
    mediaLog('subs.sync.window', { at: start, ref: 'speech', seconds: +(samples.length / SAMPLE_RATE).toFixed(1), ms, buffered })
    return { start, kind: 'speech', values: speechActivity(samples, SAMPLE_RATE) }
  }

  dispose() {
    this.disposed = true
    for (const p of this.procs) p.kill()
    this.procs.clear()
  }
}

const references = new Map<string, FileReference>()

function referenceFor(source: SyncSource): FileReference | null {
  const ffmpeg = ffmpegDir()
  if (!ffmpeg || !source.plan.duration) return null
  let ref = references.get(source.file)
  // The same file opened again through a new cache address: what was read still holds, but reads go to the new one.
  if (ref && !ref.disposed && ref.source.url !== source.url) { ref.dispose(); ref = undefined }
  if (!ref || ref.disposed) {
    ref = new FileReference(source, ffmpeg)
    references.set(source.file, ref)
  }
  return ref
}

/** Stops the timing work for every file except `keep` (another file opened, or the player closed). */
export function stopSyncExcept(keep?: string) {
  for (const [file, ref] of references) if (file !== keep) { ref.dispose(); references.delete(file) }
}

// ── One track ───────────────────────────────────────────────────────

/**
 * A third-party track's timing. `render` returns its WebVTT for the player, as downloaded at first, then moved
 * to the file's time as matches are found. The player asks every few seconds while it's marked incomplete,
 * which it always is while the track can still be checked, and says where it is each time.
 */
export function trackSync(source: SyncSource, name: string): (raw: string, view: PlayView) => string {
  let cues: TextCue[] | null = null
  let ref: FileReference | null | undefined
  /** Pairs heard where the viewer was (window starts), the far windows (once), and what each window gave. */
  const pairs: number[][] = []
  let farStarts: number[] | null = null
  const heard = new Map<number, RefWindow | null>()
  const asking = new Set<number>()
  let anchors: Anchor[] = []
  /** Windows with enough lines to say anything (the rest are music or quiet). */
  let voting = new Set<number>()
  let analysing = false
  let again = false
  let rendered: { key: string; text: string } | null = null

  const analyse = () => {
    if (analysing) { again = true; return }
    const windows = [...heard.values()].filter((w): w is RefWindow => !!w)
    if (windows.length < 2) return
    analysing = true
    anchorsFor(windows, cues!, { maxShift: MAX_SHIFT, ratios: RATIOS, videoFps: source.plan.fps })
      .then(({ global, anchors: found }) => {
        anchors = found
        voting = new Set(global?.windowStarts ?? [])
        mediaLog('subs.sync', {
          track: name, windows: windows.map(w => `${w.start}:${w.kind}`),
          ...(global ? {
            scale: +global.scale.toFixed(6), offset: +global.offset.toFixed(3), speed: global.label, confidence: +global.confidence.toFixed(1),
            margin: +global.margin.toFixed(2), perWindow: global.windowOffsets, agree: global.agree
          } : { none: true }),
          timings: found.map(a => ({ offset: +a.offset.toFixed(3), scale: +a.scale.toFixed(6), local: a.local, windows: a.windows }))
        })
      })
      .catch(err => mediaLog('subs.sync.error', { track: name, error: String(err) }))
      .finally(() => {
        analysing = false
        if (again) { again = false; analyse() }
      })
  }

  /**
   * How far apart pairs are heard around `at`: closer together where the subtitle is split into parts, or where
   * the last pair heard near here had a minute with lines that no timing explains (maybe a cut, which needs a
   * third minute to be believed).
   */
  const spacingAt = (at: number) => {
    if (anchors.length > 1) return VERIFY_CUT_SECONDS
    const nearest = pairs.filter(p => p.every(s => heard.has(s))).sort((x, y) => Math.abs(x[0] - at) - Math.abs(y[0] - at))[0]
    if (!nearest || Math.abs(nearest[0] - at) >= VERIFY_SECONDS) return VERIFY_SECONDS
    const explained = new Set(anchors.flatMap(a => a.windows))
    return nearest.some(s => voting.has(s) && !explained.has(s)) ? VERIFY_CUT_SECONDS : VERIFY_SECONDS
  }

  /** Plans what to hear for where the viewer is, and asks for what can be read now. */
  const tick = (view: PlayView) => {
    const r = ref!
    r.note(view)
    const spacing = spacingAt(view.at)
    if (pairs.length < MAX_PAIRS && !pairs.some(p => Math.abs(p[0] - r.windowAt(view.at)) < spacing)) {
      const pair = r.near(view.at)
      if (pair.length === 2) pairs.push(pair)
    }
    if (!farStarts && r.fast && pairs.length) farStarts = r.far(pairs.flat())
    // The pair where the viewer is; others and the far windows only when that costs nothing or the connection keeps up.
    const current = pairs.filter(p => Math.abs(p[0] - r.windowAt(view.at)) < spacing).flat()
    const others = [...pairs.flat(), ...(farStarts ?? [])].filter(s => !current.includes(s) && (r.fast || r.buffered(s)))
    for (const s of [...current, ...others]) {
      if (heard.has(s) || asking.has(s)) continue
      asking.add(s)
      r.window(s).then(w => {
        asking.delete(s)
        if (w === 'deferred') return
        heard.set(s, w)
        analyse()
      }, () => asking.delete(s))
    }
  }

  /** The timing in effect where the viewer is: the one whose windows are nearest. */
  const here = (at: number): Anchor | null => {
    let best: Anchor | null = null, distance = Infinity
    for (const a of anchors) {
      for (const w of a.windows) {
        const d = at < w ? w - at : at > w + WINDOW_SECONDS ? at - w - WINDOW_SECONDS : 0
        if (d < distance) { best = a; distance = d }
      }
    }
    return best
  }

  return (raw, view) => {
    cues ??= parseCues(raw)
    // Nothing read as cues here: the player gets the file as it is and parses it itself.
    if (!cues.length) return raw
    if (ref === undefined) ref = referenceFor(source)
    if (!ref || ref.disposed || cues.length < 5) return retimed(cues, [], [], true)
    tick(view)
    const current = pairs.find(p => Math.abs(p[0] - ref!.windowAt(view.at)) < spacingAt(view.at))
    const listening = analysing || asking.size > 0 || !!current?.some(s => !heard.has(s))
    const a = here(view.at)
    let notes: string[]
    if (a) {
      const via = a.windows.every(s => heard.get(s)?.kind === 'subtitles') ? 'subtitles' : 'speech'
      notes = [`${SYNC_NOTE} scale=${a.scale.toFixed(6)} offset=${a.offset.toFixed(3)} via=${via} parts=${anchors.length} speed=${a.label}`]
    } else {
      // While listening, about how long it will take (`eta=` seconds; `wait`: it needs playback to get further).
      const left = current?.filter(s => !heard.has(s)) ?? []
      const eta = left.length ? ref!.eta(left) : null
      notes = [listening ? `${SYNC_PENDING}${eta ? ` eta=${Math.round(eta.seconds)}${eta.waits ? ' wait' : ''}` : ''}` : SYNC_UNSURE]
    }
    const key = `${anchors.map(x => `${x.scale}/${x.offset}/${x.windows.join(',')}`).join(';')}|${notes.join()}`
    if (rendered?.key !== key) rendered = { key, text: retimed(cues, anchors, notes, false) }
    return rendered.text
  }
}
