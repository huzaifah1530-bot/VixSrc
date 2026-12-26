// Automatic timing for third-party subtitles on Torrentio files (see
// align.ts for the method). When the viewer turns one of those tracks on:
//
//   1. FFmpeg reads the sound of the two minutes from where the viewer is.
//      When both agree on an offset it's used at once, a few seconds after
//      the track is chosen.
//   2. It then reads a minute at 30 %, 55 % and 80 % of the file. Over five
//      minutes far apart, the speed of a subtitle made for another frame rate
//      shows, and the offset and speed found together replace step 1's.
//
// Where playback has already read lines of the file's own subtitle track
// (the remux runs collect them), those stand in for the sound: they're exact
// and cost nothing.
//
// FFmpeg reads the local file cache like every other reader, so nothing is
// downloaded twice: the player later plays those bytes from the cache. The
// minutes at 30–80 % are downloaded before the viewer gets there (3 minutes
// of video), which is the cost of finding drift before it shows.
//
// What the windows found is kept per file, so another track, or the same one
// chosen again, is lined up without reading anything.
import { spawn, type ChildProcess } from 'node:child_process'
import { DESKTOP_UA } from '../http'
import { INCOMPLETE } from '../media/cues'
import { ffmpegBin, ffmpegDir, type PlaybackPlan, type ProbeStream } from '../media/ffmpeg'
import { mediaLog } from '../media/log'
import { acceptable, align, lineActivity, RATIOS, speechActivity, toVideoTime, type Alignment, type RefWindow, type Span } from './align'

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

/** What the player is told about a track's timing, on a NOTE line it reads. */
export const SYNC_NOTE = 'NOTE vela-sync'

/** WebVTT of `cues` moved to the playing file's time by `a` (as they are without one). */
export function retimed(cues: TextCue[], a: Alignment | null, how: string | null, complete: boolean): string {
  const out = ['WEBVTT']
  if (a && how) out.push(`${SYNC_NOTE} scale=${a.scale.toFixed(6)} offset=${a.offset.toFixed(3)} via=${how} speed=${a.label}`)
  for (const c of cues) {
    const start = a ? toVideoTime(a, c.start) : c.start, end = a ? toVideoTime(a, c.end) : c.end
    if (end <= 0) continue
    out.push(`${clock(start)} --> ${clock(end)}\n${c.text}`)
  }
  if (!complete) out.push(INCOMPLETE)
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

class FileReference {
  private windows = new Map<number, Promise<RefWindow | null>>()
  private queue: Promise<unknown> = Promise.resolve()
  private procs = new Set<ChildProcess>()
  private readonly track: ProbeStream | null
  disposed = false

  constructor(readonly source: SyncSource, private ffmpeg: string) {
    this.track = referenceTrack(source.plan)
  }

  get duration() { return this.source.plan.duration }

  private clamp(at: number) {
    return Math.max(0, Math.min(Math.floor(at), Math.floor(this.duration - WINDOW_SECONDS)))
  }

  /**
   * The two minutes from the viewer at `at` (the one before, at the end of the file). Both are watched
   * next anyway, and two separate minutes have to agree before a timing is used.
   */
  near(at: number): number[] {
    const first = this.clamp(at)
    const second = first + 2 * WINDOW_SECONDS <= this.duration ? first + WINDOW_SECONDS : first - WINDOW_SECONDS
    return second >= 0 ? [first, second] : [first]
  }

  /** Starts of the far windows, leaving out any that overlap `taken`. */
  far(taken: number[]): number[] {
    const out: number[] = []
    for (const part of FAR_WINDOWS) {
      const start = this.clamp(part * this.duration)
      if ([...taken, ...out].every(s => Math.abs(s - start) >= WINDOW_SECONDS)) out.push(start)
    }
    return out
  }

  /** One window, read once (later calls share it). Windows are read one at a time. */
  window(start: number): Promise<RefWindow | null> {
    let w = this.windows.get(start)
    if (!w) {
      w = this.queue.then(() => (this.disposed ? null : this.read(start)))
      this.queue = w.catch(() => null)
      this.windows.set(start, w)
    }
    return w
  }

  private read(start: number): Promise<RefWindow | null> {
    const own = this.ownWindow(start)
    // Playback has read this minute and nobody talks in it: its sound has nothing to add either.
    if (own === 'quiet') return Promise.resolve(null)
    if (own) return Promise.resolve(own)
    const { plan, url } = this.source
    if (!plan.audio) return Promise.resolve(null)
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
      const chunks: Buffer[] = []
      let stderr = ''
      proc.stdout!.on('data', (d: Buffer) => chunks.push(d))
      proc.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-500) })
      const timer = setTimeout(() => proc.kill(), WINDOW_TIMEOUT_MS)
      const done = (code: number | null) => {
        clearTimeout(timer)
        this.procs.delete(proc)
        if (this.disposed) { resolve(null); return }
        resolve(this.speech(start, Buffer.concat(chunks), code, stderr, Date.now() - began))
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

  private speech(start: number, pcm: Buffer, code: number | null, stderr: string, ms: number): RefWindow | null {
    const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.length & ~1)))
    if (samples.length < SAMPLE_RATE * 10) {
      mediaLog('subs.sync.window', { at: start, ref: 'none', code, error: stderr.trim().slice(-200), ms })
      return null
    }
    mediaLog('subs.sync.window', { at: start, ref: 'speech', seconds: +(samples.length / SAMPLE_RATE).toFixed(1), ms })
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
 * A third-party track's timing. `render` returns its WebVTT for the player:
 * as downloaded at first (marked incomplete, so the player asks again), then
 * moved to the file's time once a match is found. `at` is the viewer's position.
 */
export function trackSync(source: SyncSource, name: string): (raw: string, at: number) => string {
  let cues: TextCue[] | null = null
  let state: 'idle' | 'running' | 'done' = 'idle'
  let result: { a: Alignment; how: string } | null = null

  const how = (windows: RefWindow[]) => (windows.every(w => w.kind === 'subtitles') ? 'subtitles' : 'speech')

  const run = async (at: number) => {
    const ref = referenceFor(source)
    const spans = cues!
    if (!ref || spans.length < 5) { state = 'done'; return }
    const nearStarts = ref.near(at)
    const near = (await Promise.all(nearStarts.map(s => ref.window(s)))).filter((w): w is RefWindow => !!w)
    if (ref.disposed) return
    if (near.length >= 2) {
      // Two minutes where the viewer is show the offset there; the speed needs minutes far apart.
      const a = await align(near, spans, { maxShift: MAX_SHIFT, ratios: [RATIOS[0]] })
      log('offset', a, near)
      if (acceptable(a)) result = { a, how: how(near) }
    }
    const far = (await Promise.all(ref.far(nearStarts).map(s => ref.window(s)))).filter((w): w is RefWindow => !!w)
    if (ref.disposed) return
    const all = [...near, ...far]
    if (all.length >= 2) {
      // Windows that disagree on every speed point to a different cut (a scene added or removed), which one
      // mapping can't fix: the offset where the viewer is stays.
      const a = await align(all, spans, { maxShift: MAX_SHIFT, ratios: RATIOS, videoFps: source.plan.fps })
      log('full', a, all)
      if (acceptable(a)) result = { a, how: how(all) }
    }
    state = 'done'
  }

  const log = (stage: string, a: Alignment | null, windows: RefWindow[]) => mediaLog('subs.sync', {
    track: name, stage, windows: windows.map(w => `${w.start}:${w.kind}`),
    ...(a ? { scale: +a.scale.toFixed(6), offset: +a.offset.toFixed(3), speed: a.label, confidence: +a.confidence.toFixed(1), margin: +a.margin.toFixed(2), perWindow: a.windowOffsets, agree: a.agree } : { none: true }),
    used: acceptable(a)
  })

  return (raw, at) => {
    cues ??= parseCues(raw)
    // Nothing read as cues here: the player gets the file as it is and parses it itself.
    if (!cues.length) return raw
    if (state === 'idle') {
      state = 'running'
      run(at).catch(err => { state = 'done'; mediaLog('subs.sync.error', { track: name, error: String(err) }) })
    }
    return retimed(cues, result?.a ?? null, result?.how ?? null, state === 'done')
  }
}
